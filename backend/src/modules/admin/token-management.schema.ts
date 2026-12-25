import { z } from "zod";
import { TokenStatus } from "../../types/db-values";

/**
 * Token Management API 路由的 Zod 驗證 schemas
 */

// PATCH /api/admin/tokens/:tokenId/status - 更新 Token 狀態
export const updateTokenStatusSchema = {
  params: z.object({
    tokenId: z.string().uuid(),
  }),
  body: z.object({
    status: z.enum([
      TokenStatus.ACTIVE,
      TokenStatus.EXPIRED,
      TokenStatus.REVOKED,
      TokenStatus.INVALID,
    ]),
    reason: z.string().max(500).optional(),
  }),
};

// POST /api/admin/tokens/:tokenId/validate - 驗證單個 Token（IR）
export const validateTokenSchema = {
  params: z.object({
    tokenId: z.string().uuid(),
  }),
};
