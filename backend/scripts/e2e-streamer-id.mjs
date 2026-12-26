#!/usr/bin/env node
// 第 6 輪審查 AEB（rescore-2 #41）：全端 e2e 登入流程需要 seed 實況主
// （mock_streamer_ch_1，頻道 ch_1）的 streamer id（uuid，seed 時產生）。
// seed 後執行，id 印到 stdout 供 CI 寫入 E2E_STREAMER_ID：
//   DATABASE_URL=postgresql://.../e2e_test node scripts/e2e-streamer-id.mjs
// 只讀一列，不寫入；DATABASE_URL 必須指向測試庫（同 seed-guard 精神，
// 這裡再擋一次 DB 名不含 test 的連線，避免誤查正式庫）。
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.DATABASE_URL ?? "";
let databaseName = "";
try {
  databaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
} catch {
  databaseName = "";
}
if (!/(^|_)test(_|$)/i.test(databaseName)) {
  console.error(`拒絕執行：DATABASE_URL 的資料庫名稱（${databaseName || "未設定"}）不含 test`);
  process.exit(1);
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
try {
  const streamer = await prisma.streamer.findUnique({
    where: { twitchUserId: "mock_streamer_ch_1" },
    select: { id: true },
  });
  if (!streamer) {
    console.error("找不到 mock_streamer_ch_1，seed 是否已執行？");
    process.exit(1);
  }
  console.log(streamer.id);
} finally {
  await prisma.$disconnect();
}
