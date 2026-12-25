/**
 * Extension Authentication Middleware
 * P0 Security: Use dedicated JWT instead of raw viewerId
 */

import { Request, Response, NextFunction } from "express";
import { verifyExtensionToken, type ExtensionJWTPayload } from "../../utils/jwt.utils";
import { getViewerAuthSnapshotById } from "../../services/viewer-auth-snapshot.service";
import { logger } from "../../utils/logger";

// Extend Express Request to include extension user
export interface ExtensionAuthRequest extends Request {
  extensionUser?: {
    viewerId: string;
    // 第 1 輪審查 #8：middleware 已查過 snapshot，直接掛上來，handler 不用再查一次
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
      res.status(401).json({ error: "Missing authorization header" });
      return;
    }

    const token = authHeader.substring(7); // Remove "Bearer " prefix
    if (!token) {
      res.status(401).json({ error: "Invalid token format" });
      return;
    }

    // Verify JWT token
    const payload: ExtensionJWTPayload | null = verifyExtensionToken(token);
    if (!payload) {
      res.status(401).json({ error: "Invalid or expired extension token" });
      return;
    }

    // P1 Fix: Validate that viewer exists and tokenVersion matches
    const viewer = await getViewerAuthSnapshotById(payload.viewerId);

    if (!viewer) {
      res.status(401).json({ error: "Viewer not found" });
      return;
    }

    // P1 Fix: 驗證 tokenVersion，確保登出後舊 token 失效
    if (payload.tokenVersion !== viewer.tokenVersion) {
      res.status(401).json({ error: "Token has been invalidated" });
      return;
    }

    // Attach viewer info to request
    req.extensionUser = {
      viewerId: payload.viewerId,
      collectionPaused: viewer.collectionPaused,
    };

    next();
  } catch (error) {
    // 第 6 輪審查 BX：補 log，不再無聲回 500
    logger.error("ExtensionAuth", "extensionAuthMiddleware failed", error);
    res.status(500).json({ error: "Authentication error" });
  }
}
