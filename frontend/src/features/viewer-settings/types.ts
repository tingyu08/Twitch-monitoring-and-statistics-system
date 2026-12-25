// viewer 設定頁共用型別（第 6 輪審查 VX：自 page.tsx 拆出，行為不變）。
import type { ConsentCollectKey } from "@/lib/api/privacy";

export interface DataSummary {
  totalMessages: number;
  totalAggregations: number;
  channelCount: number;
  dateRange: {
    oldest: string | null;
    newest: string | null;
  };
}

// WE/TYP-2：與後端 getAllConsentStatus 對齊——10 個 collect* 開關
// 之外還含字串 consentVersion，先前 [key: string]: boolean 是漂移。
// 載入前 state 為 {}，故 collect* 皆 Partial。
export type PrivacySettings = Partial<Record<ConsentCollectKey, boolean>> & {
  consentVersion?: string;
};

export interface SettingsMessage {
  type: "success" | "error";
  text: string;
}

export type SetSettingsMessage = (message: SettingsMessage | null) => void;

export interface DeletionStatus {
  hasPendingDeletion: boolean;
  remainingDays?: number;
  scheduledAt?: string;
}
