/**
 * 終身統計完整重算的管理入口（runLifetimeStatsUpdate(true)）。
 *
 * README 要求欄位定義調整後手動跑一次完整重算，但以前沒有任何入口。
 * 受控方式：必須帶 --confirm-full-recompute 才會執行，避免誤觸；
 * 完整重算會與心跳／訊息 flush 序列化，請在離峰時段執行，
 * 且不要與每日 cron（凌晨 2 點）同時跑（isRunning 只擋同程序）。
 *
 * 本機：npm --workspace backend run db:recompute:lifetime-stats -- --confirm-full-recompute
 * 正式容器：node backend/dist/scripts/recompute-lifetime-stats.js --confirm-full-recompute
 */
async function main(): Promise<void> {
  // 先檢查旗標再載入 DB 模組：沒帶旗標時不連 DB、直接印用法離開。
  if (!process.argv.includes("--confirm-full-recompute")) {
    console.error(
      [
        "這會對全部 viewer×channel 配對做終身統計完整重算（耗時、與 flush 序列化）。",
        "確認要在離峰時段執行，請加旗標：",
        "  --confirm-full-recompute",
      ].join("\n")
    );
    process.exitCode = 2;
    return;
  }

  const { prisma } = await import("../db/prisma");
  const { runLifetimeStatsUpdate } = await import("../jobs/update-lifetime-stats.job");
  try {
    console.log("[LIFETIME_RECOMPUTE] 開始完整重算（fullUpdate=true）...");
    const startedAt = Date.now();
    await runLifetimeStatsUpdate(true);
    console.log(
      `[LIFETIME_RECOMPUTE] 完成，耗時 ${Date.now() - startedAt}ms。` +
        "若 log 出現「部分完成（超時中止）」，請在離峰時段再跑一次補完。"
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error("[LIFETIME_RECOMPUTE] 執行失敗:", error);
  process.exitCode = 1;
});
