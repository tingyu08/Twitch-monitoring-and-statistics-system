import { z } from "zod";
import type { BodyOf, ParamsOf, QueryOf } from "../../middlewares/validate.middleware";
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
  // static/isDraggable/isResizable 不宣告——前端從不送、service
  // 存/讀剝除、yaml 不文件化；item 非 strict，送入（含錯型別）一律
  // 剝除，與 moved 等 RGL 欄位一致，不再只擋這三欄的型別錯誤。
});

// Dashboard Layout Schema - 允許陣列格式
const dashboardLayoutSchema = z.array(dashboardLayoutItemSchema).max(50);

// POST /api/viewer/consent - 同意隱私政策
// H1：欄位名必須和 controller（viewer.controller.ts:21 讀
// consented + consentVersion）與前端（viewerApi.submitConsent 送
// { consented, consentVersion }）一致；舊的 { consent: boolean } 會讓前端
// 每次都拿到 400。consentVersion 上限 1000：Viewer.consentVersion 是 Int?，
// 太大會讓 Postgres int4 溢位、回 500。
export const consentSchema = {
  // query 也 strict。consentVersion 放 query 會被忽略、
  // handler 以 ?? 1 把版本 1 寫進同意紀錄與稽核（下同 pref/privacy 改狀態端點）。
  query: z.strictObject({}),
  body: z.strictObject({
    consented: z.boolean(),
    consentVersion: z.number().int().min(1).max(1000).optional(),
  }),
};

// POST /api/viewer/listen-channels - 設定監聽頻道
// ZK 刻意豁免 strict（與 heartbeat 同理）：channels 為唯一
// 必填欄位，拼錯/放錯位置本就 400；此為分頁換頁自動同步，前端吞錯誤
// 回 null 後還原去重 key 重送，未來版本多帶欄位若被 strict 擋下，監聽
// 會無聲失效。內層 channel 物件同理不 strict（isLive 後端本就不採信）。
export const listenChannelsSchema = {
  body: z.object({
    // 寬鬆上限（約 MAX_FOLLOWS = 2000，Twitch 追蹤上限）：合法 dashboard 不可能
    // 超過，僅擋濫用；#12 共識：不在 schema 設硬上限 25。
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
// H1：欄位必須和 controller（viewer-privacy.controller.ts 的
// collect* 清單）一致；舊 schema 只收 trackWatchTime 等，Zod 預設 strip 會
// 把前端送的 collect* 全部刪掉，變成空 {} 還回 200。欄位清單以
// PRIVACY_COLLECT_FIELDS 為唯一來源；.strictObject 讓拼錯的欄位直接 400；
// refine 要求至少一個欄位，否則空 body 也會寫一筆空的 audit log。
const collectSettingsShape = {} as Record<PrivacyCollectField, z.ZodOptional<z.ZodBoolean>>;
for (const field of PRIVACY_COLLECT_FIELDS) {
  collectSettingsShape[field] = z.boolean().optional();
}
export const updateConsentSettingsSchema = {
  // collect* 放 query（如 ?collectChatMessages=false）以前靜默忽略、
  // 回 200 卻沒有撤回同意。
  query: z.strictObject({}),
  body: z
    .strictObject(collectSettingsShape)
    .refine((o) => Object.keys(o).length > 0, { message: "至少需要一個欄位" }),
};

// POST /api/viewer/pref/opt-all - 一鍵接受全部（僅全開，無全關）
// handler 不讀 body，帶 { enabled: false } 想全關的呼叫
// 以前會被當成接受全部並寫入 consentedAt。strictObject({}) 讓任何
// body 欄位直接 400，誤用不會留下 acceptedAll 稽核紀錄。
export const acceptAllConsentSchema = {
  // ?enabled=false 想全關以前靜默忽略、照樣全同意。
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// PUT /api/viewer/privacy/settings - 更新隱私設定
// H1：controller 全文只讀 pauseCollection，設成必填；
// dataRetentionDays / allowPublicProfile / allowStatsSharing 在整個 repo
// 只出現在舊 schema 裡，Prisma 和前端都沒有，刪掉（否則送進來回 200 卻沒有效果）。
export const updatePrivacySettingsSchema = {
  query: z.strictObject({}),
  body: z.strictObject({
    pauseCollection: z.boolean(),
  }),
};

// DELETE /api/viewer/privacy/messages - 清除全部訊息
// handler 不讀 query/body，想清單一頻道卻把 channelId
// 放 query/body 的誤用以前會刪光全部頻道（不可逆）。strict 空物件讓
// 任何參數直接 400；尾斜線形式由 routes 的 guard 另行擋下。
export const clearAllMessagesSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// DELETE /api/viewer/privacy/messages/:channelId - 清除頻道訊息
// 不可逆刪除，?before=... 或 body { before } 以前靜默忽略、
// 刪光該頻道全部訊息；query/body 與 clearAllMessages 同 strict 空物件。
export const clearChannelMessagesSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
  params: z.object({
    channelId: z.string().uuid(),
  }),
};

// POST /api/viewer/privacy/export - 請求資料匯出
// controller 不讀 body，收下 format 卻無效果違反合約
export const requestExportSchema = {
  // ?format=pdf 與 body format 同理，收下卻無效果直接 400。
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// GET /api/viewer/privacy/export/:jobId - 取得匯出狀態
export const getExportStatusSchema = {
  params: z.object({
    jobId: z.string().uuid(),
  }),
};

// POST /api/viewer/privacy/delete-account - 請求刪除帳戶
// OAuth 無密碼可確認、reason 不記錄，body 必須為空
export const deleteAccountSchema = {
  // ?confirm=false 以前靜默忽略、照樣排入刪帳冷靜期。
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// POST /api/viewer/privacy/cancel-deletion - 取消刪帳申請
// 原本無任何驗證，?confirm=false / body 欄位靜默忽略、照樣取消
// 刪帳並留下 DELETION_CANCELLED 稽核；與 delete-account 對稱 strict。
export const cancelDeletionSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// POST /api/viewer/dashboard-layout - 儲存儀表板佈局
// 頂層 body 改 strict + query strict 空物件（channelId 放 query 或
// 頂層拼錯欄位以前靜默剝掉）；layout item 維持非 strict，前端送出前
// 已只留 9 欄、其餘 RGL 欄位剝掉不影響佈局語意，陣列元素一律不 strict。
export const saveDashboardLayoutSchema = {
  query: z.strictObject({}),
  body: z.strictObject({
    channelId: z.string().uuid(),
    layout: dashboardLayoutSchema, // 使用嚴格的 layout schema
  }),
};

// GET /api/viewer/dashboard-layout/:channelId - 取得佈局
// GET 只驗 params（讀取端點不驗 body，否則帶未解析 body 變 415）。
export const getDashboardLayoutSchema = {
  params: z.object({
    channelId: z.string().uuid(),
  }),
};

// DELETE /api/viewer/dashboard-layout/:channelId - 重置佈局
// 與 GET 拆開，query+body strict 空物件，?confirm=false 不再
// 靜默忽略照樣重置。
export const deleteDashboardLayoutSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
  params: z.object({
    channelId: z.string().uuid(),
  }),
};

// 讀取端點 strict query：handler 有讀 req.query 者一律 strict，
// 誤拼參數以前靜默用預設範圍。schema 只宣告已知鍵為 optional string
// 擋未知鍵與重複參數，值的驗證維持 handler 原有 BAD_REQUEST 語意。
// GET /api/viewer/stats/:channelId、/channel-detail/:channelId
export const channelStatsQuerySchema = {
  query: z.strictObject({
    days: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
  }),
};

// GET /api/viewer/:viewerId/channels/:channelId/message-stats
export const messageStatsQuerySchema = {
  query: z.strictObject({
    startDate: z.string().optional(),
    endDate: z.string().optional(),
  }),
};

// GET /api/viewer/channels：live=true 只回直播中頻道（前端輪詢
// 用，整份清單每 5 分鐘抓一次）；未知參數與非法值一律擋下，
// 誤拼參數不再靜默回整份清單。
export const channelsQuerySchema = {
  query: z.strictObject({
    live: z.enum(["true", "false"]).optional(),
  }),
};

// DTO 由 Zod schema 推導單一來源，handler 以此標註 req，不手寫形狀。
export type ConsentDto = BodyOf<typeof consentSchema>;
export type ListenChannelsDto = BodyOf<typeof listenChannelsSchema>;
export type UpdateConsentSettingsDto = BodyOf<typeof updateConsentSettingsSchema>;
export type UpdatePrivacySettingsDto = BodyOf<typeof updatePrivacySettingsSchema>;
export type ClearChannelMessagesParams = ParamsOf<typeof clearChannelMessagesSchema>;
export type GetExportStatusParams = ParamsOf<typeof getExportStatusSchema>;
export type SaveDashboardLayoutDto = BodyOf<typeof saveDashboardLayoutSchema>;
export type DashboardLayoutParams = ParamsOf<typeof getDashboardLayoutSchema>;
export type ChannelStatsQuery = QueryOf<typeof channelStatsQuerySchema>;
export type MessageStatsQuery = QueryOf<typeof messageStatsQuerySchema>;
export type ChannelsQuery = QueryOf<typeof channelsQuerySchema>;
