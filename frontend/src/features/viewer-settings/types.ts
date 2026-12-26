// viewer 設定頁共用型別（第 6 輪審查 VX：自 page.tsx 拆出，行為不變）。
import type { Dispatch, SetStateAction } from "react";
import type { ConsentCollectKey, DataSummaryResponse } from "@/lib/api/privacy";

// WU：改別名 openapi 產生型別，不再手寫重複。
export type DataSummary = DataSummaryResponse;

// WE/TYP-2：與後端 getAllConsentStatus 對齊——10 個 collect* 開關
// 之外還含字串 consentVersion，先前 [key: string]: boolean 是漂移。
// 載入前 state 為 {}，故 collect* 皆 Partial。
export type PrivacySettings = Partial<Record<ConsentCollectKey, boolean>> & {
  consentVersion?: string;
};

export interface SettingsMessage {
  type: "success" | "error";
  text: string;
  // ACU：刪除失敗時對話框不關，頁面橫幅在 aria-modal 外（inert 且
  // 被遮罩蓋住）看不到也播不到；標 scope 的訊息改顯示在對話框內，
  // 對話框已關閉時才回頁面橫幅。未標者一律走頁面橫幅。
  scope?: "deleteDialog";
}

// ABM：放寬為 useState setter 本來的型別，清訊息 timer 才能用
// functional update 只清自己設的那則（見 settingsMessage.ts）。
export type SetSettingsMessage = Dispatch<SetStateAction<SettingsMessage | null>>;

export interface DeletionStatus {
  hasPendingDeletion: boolean;
  remainingDays?: number;
  scheduledAt?: string;
}
