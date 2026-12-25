import { z } from "zod";
import { PRIVACY_COLLECT_FIELDS } from "../../services/privacy-consent.service";
import type { PrivacyCollectField } from "../../services/privacy-consent.service";

/**
 * Viewer API 路由的 Zod 驗證 schemas
 */

// Dashboard Layout Item Schema
// 定義儀表板卡片的配置結構
const dashboardLayoutItemSchema = z.object({
  i: z.string().min(1).max(50), // 卡片 ID
  x: z.number().int().min(0).max(100), // X 座標
  y: z.number().int().min(0).max(1000), // Y 座標
  w: z.number().int().min(1).max(24), // 寬度
  h: z.number().int().min(1).max(50), // 高度
  minW: z.number().int().min(1).max(24).optional(),
  minH: z.number().int().min(1).max(50).optional(),
  maxW: z.number().int().min(1).max(24).optional(),
  maxH: z.number().int().min(1).max(50).optional(),
  static: z.boolean().optional(),
  isDraggable: z.boolean().optional(),
  isResizable: z.boolean().optional(),
});

// Dashboard Layout Schema - 允許陣列格式
const dashboardLayoutSchema = z.array(dashboardLayoutItemSchema).max(50);

// POST /api/viewer/consent - 同意隱私政策
// 第 3 輪審查 H1：欄位名必須和 controller（viewer.controller.ts:21 讀
// consented + consentVersion）與前端（viewerApi.submitConsent 送
// { consented, consentVersion }）一致；舊的 { consent: boolean } 會讓前端
// 每次都拿到 400。consentVersion 上限 1000：Viewer.consentVersion 是 Int?，
// 太大會讓 Postgres int4 溢位、回 500。
export const consentSchema = {
  body: z.strictObject({
    consented: z.boolean(),
    consentVersion: z.number().int().min(1).max(1000).optional(),
  }),
};

// POST /api/viewer/listen-channels - 設定監聽頻道
export const listenChannelsSchema = {
  body: z.object({
    // 寬鬆上限（約 MAX_FOLLOWS = 2000，Twitch 追蹤上限）：合法 dashboard 不可能
    // 超過，僅擋濫用；第 1 輪審查 #12 共識：不在 schema 設硬上限 25。
    channels: z
      .array(
        z.object({
          channelName: z.string().min(1),
          isLive: z.boolean(),
        })
      )
      .max(2000),
  }),
};

// PATCH /api/viewer/privacy/consent - 更新同意設定
// 第 3 輪審查 H1：欄位必須和 controller（viewer-privacy.controller.ts 的
// collect* 清單）一致；舊 schema 只收 trackWatchTime 等，Zod 預設 strip 會
// 把前端送的 collect* 全部刪掉，變成空 {} 還回 200。欄位清單以
// PRIVACY_COLLECT_FIELDS 為唯一來源；.strictObject 讓拼錯的欄位直接 400；
// refine 要求至少一個欄位，否則空 body 也會寫一筆空的 audit log。
const collectSettingsShape = {} as Record<PrivacyCollectField, z.ZodOptional<z.ZodBoolean>>;
for (const field of PRIVACY_COLLECT_FIELDS) {
  collectSettingsShape[field] = z.boolean().optional();
}
export const updateConsentSettingsSchema = {
  body: z
    .strictObject(collectSettingsShape)
    .refine((o) => Object.keys(o).length > 0, { message: "至少需要一個欄位" }),
};

// POST /api/viewer/pref/opt-all - 一鍵接受全部（僅全開，無全關）
// 第 6 輪審查 UV：handler 不讀 body，帶 { enabled: false } 想全關的呼叫
// 以前會被當成接受全部並寫入 consentedAt。strictObject({}) 讓任何
// body 欄位直接 400，誤用不會留下 acceptedAll 稽核紀錄。
export const acceptAllConsentSchema = {
  body: z.strictObject({}),
};

// PUT /api/viewer/privacy/settings - 更新隱私設定
// 第 3 輪審查 H1：controller 全文只讀 pauseCollection，設成必填；
// dataRetentionDays / allowPublicProfile / allowStatsSharing 在整個 repo
// 只出現在舊 schema 裡，Prisma 和前端都沒有，刪掉（否則送進來回 200 卻沒有效果）。
export const updatePrivacySettingsSchema = {
  body: z.strictObject({
    pauseCollection: z.boolean(),
  }),
};

// DELETE /api/viewer/privacy/messages - 清除全部訊息
// 第 6 輪審查 VF：handler 不讀 query/body，想清單一頻道卻把 channelId
// 放 query/body 的誤用以前會刪光全部頻道（不可逆）。strict 空物件讓
// 任何參數直接 400；尾斜線形式由 routes 的 guard 另行擋下。
export const clearAllMessagesSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// DELETE /api/viewer/privacy/messages/:channelId - 清除頻道訊息
export const clearChannelMessagesSchema = {
  params: z.object({
    channelId: z.string().uuid(),
  }),
};

// POST /api/viewer/privacy/export - 請求資料匯出
// 第 6 輪審查 IQ：controller 不讀 body，收下 format 卻無效果違反合約
export const requestExportSchema = {
  body: z.strictObject({}),
};

// GET /api/viewer/privacy/export/:jobId - 取得匯出狀態
export const getExportStatusSchema = {
  params: z.object({
    jobId: z.string().uuid(),
  }),
};

// POST /api/viewer/privacy/delete-account - 請求刪除帳戶
// 第 6 輪審查 IQ：OAuth 無密碼可確認、reason 不記錄，body 必須為空
export const deleteAccountSchema = {
  body: z.strictObject({}),
};

// POST /api/viewer/dashboard-layout - 儲存儀表板佈局
export const saveDashboardLayoutSchema = {
  body: z.object({
    channelId: z.string().uuid(),
    layout: dashboardLayoutSchema, // 使用嚴格的 layout schema
  }),
};

// GET /api/viewer/dashboard-layout/:channelId - 取得佈局
export const getDashboardLayoutSchema = {
  params: z.object({
    channelId: z.string().uuid(),
  }),
};
