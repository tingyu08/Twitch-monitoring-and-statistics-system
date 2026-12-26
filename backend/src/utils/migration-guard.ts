/**
 * 部署 migration 守衛。production 健康檢查比對映像內
 * prisma/migrations 目錄與 _prisma_migrations 已套用紀錄，
 * 有未套用 migration 時 health 回 503，部署走既有回滾流程，
 * 不再出現「新碼已部署、schema 未套用、CI 綠燈」的假成功。
 * （prisma CLI 在 dependencies、正式映像內有，起 CI 還離線驗證；
 * 健康檢查不 spawn CLI，改直接比對目錄與 _prisma_migrations 紀錄。）
 */
import fs from "fs";
import path from "path";
import { z } from "zod";

import { parseRawRows } from "../db/raw-rows";
import { logger } from "./logger";

// src/utils 與 dist/utils 深度相同，../../prisma/migrations 皆指向 backend/prisma
const MIGRATIONS_DIR = path.resolve(__dirname, "../../prisma/migrations");
let lastLoggedPendingKey = "";
let lastLoggedPendingAt = 0;

export function computePendingMigrations(
  localMigrations: string[],
  appliedMigrations: string[]
): string[] {
  const applied = new Set(appliedMigrations);
  return localMigrations.filter((name) => !applied.has(name)).sort();
}

export function listLocalMigrations(dir: string = MIGRATIONS_DIR): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

interface MigrationQueryClient {
  $queryRaw: <T>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
}

/**
 * 回傳未套用 migration 名稱；非 production 一律回空陣列（開發/測試不擋）。
 * 查詢或讀目錄失敗時 throw，由 health 轉 503（fail-closed）。
 */
export async function getPendingMigrations(
  client: MigrationQueryClient,
  dir: string = MIGRATIONS_DIR
): Promise<string[]> {
  if (process.env.NODE_ENV !== "production") return [];
  const local = listLocalMigrations(dir);
  const rows = parseRawRows(
    "applied-migrations",
    z.object({ migration_name: z.string() }),
    await client.$queryRaw`
      SELECT migration_name FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
    `
  );
  const pending = computePendingMigrations(
    local,
    rows.map((row) => row.migration_name)
  );
  if (pending.length > 0) {
    // 同一份 pending 清單 10 分鐘只記一次，避免 health 每 5 秒洗 log
    const key = pending.join(",");
    const now = Date.now();
    if (key !== lastLoggedPendingKey || now - lastLoggedPendingAt >= 10 * 60 * 1000) {
      lastLoggedPendingKey = key;
      lastLoggedPendingAt = now;
      logger.error(
        "Health",
        `未套用 migration（${pending.length}）：${pending.join(", ")}，請先套用再部署`
      );
    }
  }
  return pending;
}
