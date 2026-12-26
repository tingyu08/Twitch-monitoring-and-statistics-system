// 隱私設定類別定義 (Simplified for i18n)
// collectDailyWatchTime 與 collectChatMessages 是收集開關（後端
// 寫入路徑資格檢查）；其餘 8 個是顯示開關（衍生資料無獨立收集
// 表，關閉後後端遮罩回傳並以 hiddenSections 標示、前端隱藏區塊）。
import type { ConsentCollectKey } from "@/lib/api/privacy";

export const privacyCategories: {
  id: string;
  settings: { key: ConsentCollectKey; effect: "collect" | "display" }[];
}[] = [
  {
    id: "watchTime",
    settings: [
      { key: "collectDailyWatchTime", effect: "collect" },
      { key: "collectWatchTimeDistribution", effect: "display" },
      { key: "collectMonthlyAggregates", effect: "display" },
    ],
  },
  {
    id: "messages",
    settings: [
      { key: "collectChatMessages", effect: "collect" },
      { key: "collectInteractions", effect: "display" },
      { key: "collectInteractionFrequency", effect: "display" },
    ],
  },
  {
    id: "badges",
    settings: [
      { key: "collectBadgeProgress", effect: "display" },
      { key: "collectFootprintData", effect: "display" },
    ],
  },
  {
    id: "analytics",
    settings: [
      { key: "collectRankings", effect: "display" },
      { key: "collectRadarAnalysis", effect: "display" },
    ],
  },
];
