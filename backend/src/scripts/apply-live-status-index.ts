import { Prisma } from "@prisma/client";
import { z } from "zod";

import { parseRawRows } from "../db/raw-rows";

import { prisma } from "../db/prisma";

async function main(): Promise<void> {
  console.log("\n[SCHEMA-03] 套用 channels_isMonitored_id_idx\n");

  try {
    // 主池 statement_timeout 60s 可能砍大表建索引，交易內
    // SET LOCAL 0 只放寬本交易（CREATE INDEX 非 CONCURRENT 可入交易）。
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = 0`;
      await tx.$executeRaw(Prisma.sql`
        CREATE INDEX IF NOT EXISTS "channels_isMonitored_id_idx"
          ON "channels"("isMonitored", "id")
      `);
    });
  } catch (error) {
    console.error("索引建立失敗。請確認目前連線到正確資料庫且 channels 表存在。", error);
    process.exitCode = 1;
    return;
  }

  const indexRows = parseRawRows(
    "apply-live-status-index",
    z.object({ name: z.string() }),
    await prisma.$queryRaw(Prisma.sql`
    SELECT indexname AS name
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'channels_isMonitored_id_idx'
  `)
  );

  if (indexRows.length === 0) {
    console.error("索引建立後仍查無結果，請手動檢查資料庫權限/連線。\n");
    process.exitCode = 1;
    return;
  }

  console.log("索引已建立: channels_isMonitored_id_idx\n");
}

main()
  .catch((error) => {
    console.error("SCHEMA-03 執行失敗:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
