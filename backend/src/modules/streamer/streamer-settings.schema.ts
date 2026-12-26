import { z } from "zod";
import type { ParamsOf, QueryOf } from "../../middlewares/validate.middleware";

// Twitch broadcaster_language 除 ISO 639-1 兩碼外還有
// 小寫地區碼（如 zh-hk）、asl、other；地區碼大小寫都收（相容既有 zh-TW）。
const languageCodeRegex = /^(?:[a-z]{2}(?:-[A-Za-z]{2})?|asl|other)$/;

// Twitch tag 只允許字母與數字（含 CJK 等 Unicode 字母），
// 不可含空白或符號；先在 schema 擋下，不要等 Twitch 回 400。
// 印地文/泰文等字母需搭配組合記號（\p{M}），否則整包 tags 存不了；
// 先 NFC 正規化再以 code point 數比 25 字上限（UTF-16 長度會把擴充平面字算成 2）。
const tagSchema = z
  .string()
  .trim()
  .transform((value) => value.normalize("NFC"))
  .pipe(
    z
      .string()
      .min(1)
      .refine((value) => Array.from(value).length <= 25, "Tags must be at most 25 characters")
      .regex(/^[\p{L}\p{M}\p{N}]+$/u, "Tags may only contain letters and numbers")
  );
const tagsSchema = z.array(tagSchema).max(10);

// settings/templates body 改 strictObject + query strict
// 空物件。以前 { title, gameid } 拼錯分類欄位回 200 卻沒改分類、參數放
// query 也靜默忽略；前端合法 payload 只送 schema 內欄位且無 query。
export const updateSettingsSchema = {
  query: z.strictObject({}),
  body: z
    .strictObject({
      title: z.string().trim().min(1).max(140).optional(),
      // 允許 ""，代表清除 Twitch 遊戲分類（Twitch 以空字串移除）。
      gameId: z.string().trim().max(64).optional(),
      tags: tagsSchema.optional(),
      language: z.string().trim().regex(languageCodeRegex, "Invalid language code").optional(),
    })
    .refine((payload) => Object.keys(payload).length > 0, {
      message: "At least one field is required",
    }),
};

export const createTemplateSchema = {
  query: z.strictObject({}),
  body: z.strictObject({
    templateName: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(140),
    gameId: z.string().trim().min(1).max(64).optional(),
    gameName: z.string().trim().min(1).max(120).optional(),
    tags: tagsSchema.optional(),
    language: z.string().trim().regex(languageCodeRegex, "Invalid language code").optional(),
  }),
};

export const updateTemplateSchema = {
  query: z.strictObject({}),
  body: z
    .strictObject({
      templateName: z.string().trim().min(1).max(80).optional(),
      title: z.string().trim().min(1).max(140).optional(),
      gameId: z.string().trim().min(1).max(64).optional(),
      gameName: z.string().trim().min(1).max(120).optional(),
      tags: tagsSchema.optional(),
      language: z.string().trim().regex(languageCodeRegex, "Invalid language code").optional(),
    })
    .refine((payload) => Object.keys(payload).length > 0, {
      message: "At least one field is required",
    }),
};

// DELETE /api/streamer/templates/:id - 刪除模板
// 原本無驗證，?confirm=false / body 欄位靜默忽略照樣刪除。
// 不驗 id 格式：template id 為一般字串，非 uuid 維持 service 回 404
//（與 PUT 一致），只擋 query/body 誤用。
export const deleteTemplateSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// 遊戲搜尋 q 長度上限，避免超長輸入被當上游故障 502
// 已宣告的 query schema 一律 strict，?query=foo 誤用
// 以前靜默忽略 q、回空結果，看起來像查無遊戲。
export const searchGamesSchema = {
  query: z.strictObject({
    q: z.string().max(100).optional(),
  }),
};

/**
 * DTO 由 schema 推導（z.infer），與驗證規則單一來源：
 * 以前手寫 interface 與 schema 各寫一份，createTemplate 的 title
 * 在 schema 必填、DTO 卻標選填，已經不一致。
 */
export type UpdateChannelInfoDto = z.infer<typeof updateSettingsSchema.body>;
export type CreateTemplateDto = z.infer<typeof createTemplateSchema.body>;
export type UpdateTemplateDto = z.infer<typeof updateTemplateSchema.body>;

// DTO 由 Zod schema 推導單一來源，handler 以此標註 req，不手寫形狀。
export type SearchGamesQuery = QueryOf<typeof searchGamesSchema>;
export type DeleteTemplateParams = ParamsOf<typeof deleteTemplateSchema>;
export type UpdateTemplateParams = ParamsOf<typeof updateTemplateSchema>;
