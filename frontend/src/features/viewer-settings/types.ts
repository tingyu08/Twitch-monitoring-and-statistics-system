// viewer 設定頁共用型別（第 6 輪審查 VX：自 page.tsx 拆出，行為不變）。

export interface DataSummary {
  totalMessages: number;
  totalAggregations: number;
  channelCount: number;
  dateRange: {
    oldest: string | null;
    newest: string | null;
  };
}

export interface PrivacySettings {
  [key: string]: boolean;
}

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
