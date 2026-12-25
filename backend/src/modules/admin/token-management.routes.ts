/**
 * Token Management Routes
 *
 * 管理員端點用於：
 * - 查看 Token 狀態統計
 * - 手動觸發 Token 驗證
 * - 標記特定 Token 狀態
 */

import { Router, Request, Response } from "express";
import {
  tokenValidationService,
  TokenStatus,
  type TokenStatusType,
} from "../../services/token-validation.service";
// ARC-2 例外：admin 路由直接觸發/查詢 token 驗證 job，屬管理端編排入口。
// eslint-disable-next-line no-restricted-imports
import {
  validateTokensJob,
  getLastRunResult,
  getTokenStatusStats,
  validateSingleToken,
} from "../../jobs/validate-tokens.job";
import { logger } from "../../utils/logger";
import { getSingleStringValue } from "../../utils/request-values";
import { validateRequest } from "../../middlewares/validate.middleware";
import * as schemas from "./token-management.schema";

const router = Router();

/**
 * GET /api/admin/tokens/stats
 * 獲取 Token 狀態統計
 */
router.get("/stats", async (_req: Request, res: Response) => {
  try {
    const stats = await getTokenStatusStats();

    // 第 6 輪審查 NY：移除 activeProviders/activeUserIds 假統計
    //（user provider 死碼移除後永遠 0/[]，且原本還重複查一次 tokenStats）
    res.json({
      success: true,
      data: {
        tokenStats: stats,
      },
    });
  } catch (error) {
    logger.error("Token Admin", "Failed to get token stats", error);
    res.status(500).json({
      success: false,
      error: "Failed to get token stats",
      code: "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /api/admin/tokens/validate-all
 * 手動觸發驗證所有 Token
 */
router.post("/validate-all", async (_req: Request, res: Response) => {
  try {
    logger.info("Token Admin", "Manual token validation triggered");

    // 執行驗證任務
    const result = await validateTokensJob();

    res.json({
      success: result.success,
      data: {
        duration: `${result.durationMs}ms`,
        stats: result.stats,
        errors: result.errors.slice(0, 10), // 只返回前 10 個錯誤
        hasMoreErrors: result.errors.length > 10,
      },
    });
  } catch (error) {
    logger.error("Token Admin", "Manual validation failed", error);
    res.status(500).json({
      success: false,
      error: "Failed to run token validation",
      code: "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /api/admin/tokens/recover-invalid
 * 一次性修復被誤標為 invalid 的 Token（第 3 輪審查 H2）
 * 對有 refreshToken 的 invalid token 逐筆試刷新，成功就改回 active。
 * 刷新失敗本來就是 INVALID，沒有風險。不放進每日排程，只手動觸發。
 */
router.post("/recover-invalid", async (_req: Request, res: Response) => {
  try {
    logger.info("Token Admin", "Manual invalid-token recovery triggered");

    const result = await tokenValidationService.recoverInvalidTokensWithRefresh();

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    logger.error("Token Admin", "Failed to recover invalid tokens", error);
    res.status(500).json({
      success: false,
      error: "Failed to recover invalid tokens",
      code: "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /api/admin/tokens/:tokenId/validate
 * 驗證單個 Token
 */
router.post(
  "/:tokenId/validate",
  validateRequest(schemas.validateTokenSchema),
  async (req: Request, res: Response) => {
    try {
      const tokenId = getSingleStringValue(req.params.tokenId);

      if (!tokenId) {
        return res
          .status(400)
          .json({ success: false, error: "tokenId is required", code: "BAD_REQUEST" });
      }

      const result = await validateSingleToken(tokenId);

      // 第 6 輪審查 IR：不存在的 tokenId 回 404，與 PATCH status 一致
      if (result.notFound) {
        return res
          .status(404)
          .json({ success: false, error: "Token not found", code: "TOKEN_NOT_FOUND" });
      }

      res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      logger.error("Token Admin", `Failed to validate token ${req.params.tokenId}`, error);
      res.status(500).json({
        success: false,
        error: "Failed to validate token",
        code: "INTERNAL_ERROR",
      });
    }
  }
);

/**
 * PATCH /api/admin/tokens/:tokenId/status
 * 手動更新 Token 狀態
 */
router.patch(
  "/:tokenId/status",
  validateRequest(schemas.updateTokenStatusSchema),
  async (req: Request, res: Response) => {
    try {
      const tokenId = getSingleStringValue(req.params.tokenId);
      const { status, reason } = req.body;

      if (!tokenId) {
        return res
          .status(400)
          .json({ success: false, error: "tokenId is required", code: "BAD_REQUEST" });
      }

      // 驗證狀態值
      const validStatuses: TokenStatusType[] = [
        TokenStatus.ACTIVE,
        TokenStatus.EXPIRED,
        TokenStatus.REVOKED,
        TokenStatus.INVALID,
      ];

      if (!validStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          error: `Invalid status. Must be one of: ${validStatuses.join(", ")}`,
          code: "BAD_REQUEST",
        });
      }

      await tokenValidationService.markTokenStatus(tokenId, status, reason);

      res.json({
        success: true,
        message: `Token ${tokenId} status updated to ${status}`,
      });
    } catch (error) {
      // 第 6 輪審查 HL：tokenId 不存在是客戶端錯誤，回 404 不誤報 500
      if ((error as { code?: string })?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, error: "Token not found", code: "TOKEN_NOT_FOUND" });
      }
      logger.error("Token Admin", `Failed to update token status`, error);
      res.status(500).json({
        success: false,
        error: "Failed to update token status",
        code: "INTERNAL_ERROR",
      });
    }
  }
);

/**
 * GET /api/admin/tokens/last-validation
 * 獲取上次驗證任務的結果
 */
router.get("/last-validation", async (_req: Request, res: Response) => {
  const result = getLastRunResult();

  if (!result) {
    return res.json({
      success: true,
      data: null,
      message: "No validation job has been run yet",
    });
  }

  res.json({
    success: true,
    data: {
      success: result.success,
      startTime: result.startTime,
      endTime: result.endTime,
      duration: `${result.durationMs}ms`,
      stats: result.stats,
      errorCount: result.errors.length,
    },
  });
});

/**
 * GET /api/admin/tokens/needs-refresh
 * 獲取需要刷新的 Token 列表
 */
router.get("/needs-refresh", async (_req: Request, res: Response) => {
  try {
    const tokens = await tokenValidationService.getTokensNeedingRefresh();

    res.json({
      success: true,
      data: {
        count: tokens.length,
        tokens: tokens.map((t) => ({
          id: t.id,
          ownerType: t.ownerType,
          streamerId: t.streamerId,
          viewerId: t.viewerId,
        })),
      },
    });
  } catch (error) {
    logger.error("Token Admin", "Failed to get tokens needing refresh", error);
    res.status(500).json({
      success: false,
      error: "Failed to get tokens needing refresh",
      code: "INTERNAL_ERROR",
    });
  }
});

export default router;
