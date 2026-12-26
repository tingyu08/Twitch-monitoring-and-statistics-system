/**
 * pool-config 的 lock_timeout / idle_in_transaction_session_timeout
 * 真 PostgreSQL 整合測試（TEST_POSTGRES_URL 有設定時才執行，CI 已設
 * postgres service；本機無 PG 時 skip）。
 *
 * 單元測試只能驗 resolvePoolConfig 的值，驗不到 pg 是否真的以
 * startup 參數送出、Prisma adapter-pg 包裝後的 55P03
 * （lock_timeout）錯誤分類。這裡用 resolvePoolConfig
 * 建真 PrismaPg 連線：SHOW 兩參數、另一條 pg 連線持 advisory lock
 * 讓 raw query 等鎖逾時，斷言 isTransientDbError /
 * isInfrastructureError 對真錯誤都為 true。
 * idle timeout 只驗 SHOW 值不觸發（env 下限 20s，觸發太慢）。
 */
import { Client } from "pg";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

import { z } from "zod";

import { parseRawRows } from "../raw-rows";
import { describePg, TEST_POSTGRES_URL } from "../../../test-helpers/pg-test-db";
import { resolvePoolConfig } from "../pool-config";
import { isDataError, isInfrastructureError, isTransientDbError } from "../../utils/db-errors";

// 任意固定 key，只在本測試內互斥
const ADVISORY_LOCK_KEY = 727_001;

describePg("pool-config timeouts (YU, real PostgreSQL)", () => {
  let prisma: PrismaClient;
  let holder: Client;

  beforeAll(async () => {
    const adapter = new PrismaPg({
      connectionString: TEST_POSTGRES_URL as string,
      ...resolvePoolConfig({
        DB_LOCK_TIMEOUT_MS: "1000",
        DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "30000",
      }),
    });
    prisma = new PrismaClient({ adapter });
    holder = new Client({ connectionString: TEST_POSTGRES_URL });
    await holder.connect();
  });

  afterAll(async () => {
    await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end();
    await prisma.$disconnect();
  });

  it("applies lock_timeout and idle_in_transaction_session_timeout as session settings", async () => {
    const rows = parseRawRows(
      "pool-timeout-settings",
      z.object({ lock_timeout: z.string(), idle_timeout: z.string() }),
      await prisma.$queryRaw`SELECT current_setting('lock_timeout') AS lock_timeout,
             current_setting('idle_in_transaction_session_timeout') AS idle_timeout`
    );
    expect(rows[0]!.lock_timeout).toBe("1s");
    expect(rows[0]!.idle_timeout).toBe("30s");
  });

  it("lock wait beyond lock_timeout fails with 55P03 classified transient+infrastructure", async () => {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock($1)", [ADVISORY_LOCK_KEY]);
    try {
      const startedAt = Date.now();
      const error: unknown =
        await prisma.$queryRaw`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_KEY})`.then(
          () => null,
          (err: unknown) => err
        );
      // 有界返回（約 1s），不是無限等鎖
      expect(Date.now() - startedAt).toBeLessThan(10000);
      expect(error).not.toBeNull();
      expect(isTransientDbError(error)).toBe(true);
      expect(isInfrastructureError(error)).toBe(true);
      expect(isDataError(error)).toBe(false);
    } finally {
      await holder.query("ROLLBACK");
    }
  }, 20000);
});
