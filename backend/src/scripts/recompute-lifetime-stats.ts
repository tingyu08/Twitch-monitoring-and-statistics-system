/**
 * 終身統計完整重算的管理入口（runLifetimeStatsUpdate(true)）。
 *
 * README 要求欄位定義調整後手動跑一次完整重算，但以前沒有任何入口。
 * 受控方式：必須帶 --confirm-full-recompute 才會執行，避免誤觸；
 * 完整重算會與心跳／訊息 flush 序列化，請在離峰時段執行，
 * 且不要與每日 cron（凌晨 2 點，程序時區；正式映像為 UTC）同時跑
 * （isRunning 只擋同程序）。
 *
 * YG：全量不受 LIFETIME_UPDATE_MAX_RUNTIME_MS 截斷（該時限只管每日
 * 增量 cron），會跑到全部配對／排名／摘要完成；中斷（Ctrl-C、部署）
 * 後從頭重跑，已改寫的配對在重跑完成前暫時沒有新排名／摘要。
 * 正式容器請用 docker exec -it，否則 Ctrl-C 傳不進容器。
 * exit code：0=完成、1=未完成／失敗／被跳過（請看 log 後重跑）、
 * 2=未帶確認旗標。
 *
 * 本機：npm --workspace backend run db:recompute:lifetime-stats -- --confirm-full-recompute
 * 正式容器：node backend/dist/scripts/recompute-lifetime-stats.js --confirm-full-recompute
 *
 * YN 記憶體量化：全量去重集合約 325B/配對、觀眾集合約 141B/觀眾
 * 整輪保留（50 萬組配對約 155MB＋觀眾集合）；若 OOM，以
 * node --max-old-space-size=<MB> 加大 heap 重跑，docker exec 與
 * server 共用容器記憶體上限，勿在尖峰時段硬跑。
 */
export async function main(argv: string[] = process.argv): Promise<number> {
  // 先檢查旗標再載入 DB 模組：沒帶旗標時不連 DB、直接印用法離開。
  if (!argv.includes("--confirm-full-recompute")) {
    console.error(
      [
        "這會對全部 viewer×channel 配對做終身統計完整重算（耗時、與 flush 序列化）。",
        "確認要在離峰時段執行，請加旗標：",
        "  --confirm-full-recompute",
      ].join("\n")
    );
    return 2;
  }

  const { prisma } = await import("../db/prisma");
  const { runLifetimeStatsUpdate } = await import("../jobs/update-lifetime-stats.job");
  try {
    console.log("[LIFETIME_RECOMPUTE] 開始完整重算（fullUpdate=true，不受時限截斷）...");
    const startedAt = Date.now();
    const result = await runLifetimeStatsUpdate(true);
    const durationMs = Date.now() - startedAt;
    if (result.outcome === "completed") {
      console.log(
        `[LIFETIME_RECOMPUTE] 完成，處理 ${result.processed} 組配對，耗時 ${durationMs}ms。`
      );
      return 0;
    }
    console.error(
      `[LIFETIME_RECOMPUTE] 未完成（outcome=${result.outcome}，` +
        `處理 ${result.processed} 組配對、失敗 ${result.pairFailed} 組，耗時 ${durationMs}ms），` +
        "請看上方 log 後在離峰時段重跑。"
    );
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error("[LIFETIME_RECOMPUTE] 執行失敗:", error);
      process.exitCode = 1;
    });
}
