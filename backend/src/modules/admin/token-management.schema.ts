import { z } from "zod";
import type { BodyOf, ParamsOf } from "../../middlewares/validate.middleware";
import { TokenStatus } from "../../types/db-values";

/**
 * Token Management API 路由的 Zod 驗證 schemas
 */

// POST /api/admin/tokens/validate-all、/recover-invalid - 批次操作
// 兩者原本無任何驗證，?dryRun=true 或 body { dryRun: true }
// 會被靜默忽略、照樣真驗證/真刷新 token（dryRun 功能不存在）。
// query+body 皆 strict 空物件，誤用直接 400，不執行批次操作。
export const validateAllTokensSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
};

export const recoverInvalidTokensSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// PATCH /api/admin/tokens/:tokenId/status - 更新 Token 狀態
// body 改 strict（拼錯欄位如 reasom 以前靜默剝掉、照樣改狀態），
// query 同 strict（status 放 query 以前靜默忽略、body 合法時照樣執行）。
export const updateTokenStatusSchema = {
  query: z.strictObject({}),
  params: z.object({
    tokenId: z.string().uuid(),
  }),
  body: z.strictObject({
    status: z.enum([
      TokenStatus.ACTIVE,
      TokenStatus.EXPIRED,
      TokenStatus.REVOKED,
      TokenStatus.INVALID,
    ]),
    reason: z.string().max(500).optional(),
  }),
};

// POST /api/admin/tokens/:tokenId/validate - 驗證單個 Token
// 補 query+body strict 空物件，?dryRun=true 不再靜默真驗證。
export const validateTokenSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
  params: z.object({
    tokenId: z.string().uuid(),
  }),
};

// DTO 由 Zod schema 推導單一來源，handler 以此標註 req，不手寫形狀。
export type UpdateTokenStatusDto = BodyOf<typeof updateTokenStatusSchema>;
export type UpdateTokenStatusParams = ParamsOf<typeof updateTokenStatusSchema>;
export type ValidateTokenParams = ParamsOf<typeof validateTokenSchema>;
