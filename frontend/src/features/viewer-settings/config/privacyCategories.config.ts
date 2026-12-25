// 隱私設定類別定義 (Simplified for i18n)
// 只有 collectDailyWatchTime 與 collectChatMessages 真的有
// 強制執行（後端寫入路徑的資格檢查）；其餘 8 個沒有獨立的寫入路徑，都是從
// 同一批原始資料算出來的，開關先設成 disabled 並標示「尚未生效」。
import type { ConsentCollectKey } from "@/lib/api/privacy";

export const privacyCategories: {
  id: string;
  settings: { key: ConsentCollectKey; enforced: boolean }[];
}[] = [
  {
    id: "watchTime",
    settings: [
      { key: "collectDailyWatchTime", enforced: true },
      { key: "collectWatchTimeDistribution", enforced: false },
      { key: "collectMonthlyAggregates", enforced: false },
    ],
  },
  {
    id: "messages",
    settings: [
      { key: "collectChatMessages", enforced: true },
      { key: "collectInteractions", enforced: false },
      { key: "collectInteractionFrequency", enforced: false },
    ],
  },
  {
    id: "badges",
    settings: [
      { key: "collectBadgeProgress", enforced: false },
      { key: "collectFootprintData", enforced: false },
    ],
  },
  {
    id: "analytics",
    settings: [
      { key: "collectRankings", enforced: false },
      { key: "collectRadarAnalysis", enforced: false },
    ],
  },
];
