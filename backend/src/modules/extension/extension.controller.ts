/**
 * Extension Controller
 * 心跳領域邏輯（驗證/dedup/buffer/flush 交易/關機排水）已移至
 * heartbeat-ingest.service；本檔只做 auth 檢查與結果 → HTTP 映射。
 *
 * P0 Security: Now uses dedicated JWT authentication instead of raw viewerId
 */

import { sendError } from "../../utils/error-response";
import { Request, Response } from "express";
import { logger } from "../../utils/logger";
import {
  EXTENSION_TOKEN_EXPIRES_IN_SECONDS,
  signExtensionToken,
  verifyAccessToken,
} from "../../utils/jwt.utils";
import type { ExtensionAuthRequest } from "./extension.middleware";
import { getViewerAuthSnapshotById } from "../../services/viewer-auth-snapshot.service";
import { ingestHeartbeat } from "./heartbeat-ingest.service";
import type { HeartbeatDto } from "./extension.schema";
import type { HeartbeatSuccessResponse } from "../../types/heartbeat-contract";
import { getStringField } from "../../utils/request-values";

/**
 * POST /api/extension/auth-token
 * Generate a dedicated extension JWT token for authenticated users
 * Requires: auth_token cookie (normal authentication)
 */
export async function getExtensionTokenHandler(req: Request, res: Response): Promise<void> {
  try {
    // Get auth token from cookie
    const authToken = getStringField(req.cookies, "auth_token");
    if (!authToken) {
      sendError(res, 401, "UNAUTHORIZED", "Not authenticated");
      return;
    }

    // Verify the access token
    const payload = verifyAccessToken(authToken);
    if (!payload || !payload.viewerId) {
      sendError(res, 401, "AUTH_TOKEN_INVALID", "Invalid session");
      return;
    }

    // Verify viewer exists and get tokenVersion
    const viewer = await getViewerAuthSnapshotById(payload.viewerId);

    if (!viewer) {
      sendError(res, 401, "AUTH_USER_NOT_FOUND", "Viewer not found");
      return;
    }

    // 與 refresh 相同的嚴格比對：登出後 tokenVersion 已遞增，舊的 access token 不得再換發
    // extension token（未帶 tokenVersion 的 access token 也一併拒絕，fail closed）。
    if (payload.tokenVersion !== viewer.tokenVersion) {
      sendError(res, 401, "AUTH_TOKEN_INVALIDATED", "Token has been invalidated");
      return;
    }

    // P1 Fix: Generate dedicated extension JWT with tokenVersion (7 天效期，註解）
    const extensionToken = signExtensionToken(payload.viewerId, viewer.tokenVersion);

    // 不在正式 log 記 viewerId（使用者行為明細），降 debug 只記事件。
    logger.debug("EXTENSION", "Generated extension token");

    // token 回應 no-store（比照 socket-token）
    res.setHeader("Cache-Control", "no-store");
    res.json({
      token: extensionToken,
      expiresIn: EXTENSION_TOKEN_EXPIRES_IN_SECONDS,
    });
  } catch (error) {
    logger.error("EXTENSION", "Token generation error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * POST /api/extension/heartbeat
 * 使用 ExtensionAuthRequest，viewerId 由 JWT 驗證而來，不信任 client 自報。
 */
export async function postHeartbeatHandler(
  req: ExtensionAuthRequest<HeartbeatDto>,
  res: Response
): Promise<void> {
  try {
    // P0 Security: viewerId is now extracted from JWT by middleware
    const viewerId = req.extensionUser?.viewerId;
    if (!viewerId) {
      sendError(res, 401, "UNAUTHORIZED", "Not authenticated");
      return;
    }

    const result = await ingestHeartbeat(viewerId, req.extensionUser?.collectionPaused, req.body);
    switch (result.kind) {
      case "shutting-down":
        sendError(res, 503, "SERVICE_UNAVAILABLE", "Server is shutting down, please retry later");
        return;
      case "paused":
        res.json({ success: true, ignored: "paused" } satisfies HeartbeatSuccessResponse);
        return;
      case "invalid":
        sendError(res, 400, "BAD_REQUEST", result.message);
        return;
      case "stale":
        res.json({ success: true, ignored: "stale" } satisfies HeartbeatSuccessResponse);
        return;
      case "deduped":
        res.json({ success: true, deduped: true } satisfies HeartbeatSuccessResponse);
        return;
      case "channel-not-tracked":
        res.json({
          success: true,
          message: "Channel not tracked",
        } satisfies HeartbeatSuccessResponse);
        return;
      case "buffer-full":
        sendError(res, 503, "SERVICE_UNAVAILABLE", "Heartbeat buffer is full, please retry later");
        return;
      case "accepted":
        res.json({ success: true } satisfies HeartbeatSuccessResponse);
        return;
      default: {
        // 窮盡檢查：漏接一種結果時請求不可掛住
        const exhaustive: never = result;
        throw new Error(`Unhandled heartbeat ingest result: ${JSON.stringify(exhaustive)}`);
      }
    }
  } catch (error) {
    logger.error("EXTENSION", "Heartbeat error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}
