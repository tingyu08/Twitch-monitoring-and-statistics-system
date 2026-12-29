/**
 * Extension Authentication Middleware
 * Security: Use dedicated JWT instead of raw viewerId
 */

import { sendError } from "../../utils/error-response";
import { Request, Response, NextFunction } from "express";
import { verifyExtensionToken, type ExtensionJWTPayload } from "../../utils/jwt.utils";
import { getViewerAuthSnapshotById } from "../../services/viewer-auth-snapshot.service";
import { logger } from "../../utils/logger";
import { hasValidConsent } from "../../services/privacy-consent.service";

// Extend Express Request to include extension user。
// body 泛型化，handler 標 ExtensionAuthRequest<Dto> 後
// req.body 是 Zod 推導型別（預設 any 維持既有相容）。
export interface ExtensionAuthRequest<
  ReqBody = any, // eslint-disable-line @typescript-eslint/no-explicit-any
> extends Request<import("express-serve-static-core").ParamsDictionary, unknown, ReqBody> {
  extensionUser?: {
    viewerId: string;
    // middleware 已查過 snapshot，直接掛上來，handler 不用再查一次
    collectionPaused?: boolean;
  };
}

/**
 * Middleware to authenticate extension requests using dedicated JWT
 * Replaces the old raw viewerId authentication
 */
export async function extensionAuthMiddleware(
  req: ExtensionAuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    // Extract token from Authorization header
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      sendError(res, 401, "UNAUTHORIZED", "Missing authorization header");
      return;
    }

    const token = authHeader.substring(7); // Remove "Bearer " prefix
    if (!token) {
      sendError(res, 401, "AUTH_TOKEN_INVALID", "Invalid token format");
      return;
    }

    // Verify JWT token
    const payload: ExtensionJWTPayload | null = verifyExtensionToken(token);
    if (!payload) {
      sendError(res, 401, "AUTH_TOKEN_INVALID", "Invalid or expired extension token");
      return;
    }

    // Validate that viewer exists and tokenVersion matches
    const viewer = await getViewerAuthSnapshotById(payload.viewerId);

    if (!viewer) {
      sendError(res, 401, "AUTH_USER_NOT_FOUND", "Viewer not found");
      return;
    }

    // 驗證 tokenVersion，確保登出後舊 token 失效
    if (payload.tokenVersion !== viewer.tokenVersion) {
      sendError(res, 401, "AUTH_TOKEN_INVALIDATED", "Token has been invalidated");
      return;
    }

    // Attach viewer info to request
    req.extensionUser = {
      viewerId: payload.viewerId,
      // 未明確同意、關閉每日觀看時數都比照暫停：心跳回 ignored paused，
      // 不收集。必須與 flush 的資格過濾（heartbeat-ingest.repository）
      // 同條件：漏掉任一項時心跳照回成功、flush 才無聲丟棄，popup
      // 就不會標示未記錄。沒有設定列視為全開，與 flush 的 NOT EXISTS 相同。
      collectionPaused:
        viewer.collectionPaused ||
        !hasValidConsent(viewer.consentedAt, viewer.consentVersion) ||
        viewer.privacyConsent?.collectDailyWatchTime === false,
    };

    next();
  } catch (error) {
    // 補 log，不再無聲回 500
    logger.error("ExtensionAuth", "extensionAuthMiddleware failed", error);
    sendError(res, 500, "INTERNAL_ERROR", "Authentication error");
  }
}
