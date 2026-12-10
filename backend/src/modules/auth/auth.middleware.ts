import type { Request, Response, NextFunction } from "express";
import {
  verifyAccessToken,
  verifyRefreshToken,
  type JWTPayload,
  type UserRole,
} from "./jwt.utils";
import { cacheManager } from "../../utils/cache-manager";
import { CacheTags } from "../../constants";
import { env } from "../../config/env";
import { prisma } from "../../db/prisma";
import {
  getViewerAuthSnapshotById,
  getViewerTokenVersionCacheKey,
} from "../viewer/viewer-auth-snapshot.service";

// 擴展 Express Request 類型以包含 user 資訊
export interface AuthRequest extends Request {
  user?: JWTPayload;
}

async function requireAuthHandler(
  req: Request,
  res: Response,
  next: NextFunction,
  allowedRoles: UserRole[] = []
) {
  try {
    const token = req.cookies.auth_token;

    if (!token) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const decoded = verifyAccessToken(token);
    if (!decoded) {
      return res.status(401).json({ error: "Invalid token" });
    }

    // 驗證 tokenVersion（只對 Viewer 進行驗證）
    if (decoded.viewerId && decoded.tokenVersion !== undefined) {
      // P1 Opt: 快取 Token Version 查詢，避免每個請求都打擊遠端 Turso DB
      // 這大幅減少了 Round Trip Latency (N requests * RTT)
      const cacheKey = getViewerTokenVersionCacheKey(decoded.viewerId);

      const currentVersion = await cacheManager.getOrSetWithTags(
        cacheKey,
        async () => {
          const snapshot = await getViewerAuthSnapshotById(decoded.viewerId);
          return snapshot?.tokenVersion ?? null;
        },
        60, // 快取 60 秒
        [`viewer:${decoded.viewerId}`, CacheTags.AUTH_TOKEN_VERSION]
      );

      if (currentVersion === null || currentVersion !== decoded.tokenVersion) {
        return res.status(401).json({ error: "Token expired" });
      }
    }

    (req as AuthRequest).user = decoded;

    // Check role if specified
    if (allowedRoles.length > 0) {
      const userRole = decoded.role;

      // Streamer 角色自動包含 Viewer 權限 (Super Role)
      const hasPermission =
        allowedRoles.includes(userRole) ||
        (userRole === "streamer" && allowedRoles.includes("viewer"));

      if (!hasPermission) {
        return res.status(403).json({ error: "Forbidden" });
      }
    }

    next();
  } catch {
    return res.status(401).json({ error: "Unauthorized" });
  }
}

type RequireAuthMiddleware = (req: Request, res: Response, next: NextFunction) => Promise<Response | void>;

export function requireAuth(allowedRoles?: UserRole[]): RequireAuthMiddleware;
export function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
  allowedRoles?: UserRole[]
): Promise<Response | void>;
export function requireAuth(
  first: Request | UserRole[] = [],
  res?: Response,
  next?: NextFunction,
  allowedRoles: UserRole[] = []
): Promise<Response | void> | RequireAuthMiddleware {
  if (Array.isArray(first)) {
    const roles = first;
    return (req: Request, response: Response, nextFn: NextFunction) =>
      requireAuthHandler(req, response, nextFn, roles);
  }

  return requireAuthHandler(first as Request, res as Response, next as NextFunction, allowedRoles);
}

// 為了向後兼容，也導出 authMiddleware
export const authMiddleware = requireAuth;

/**
 * 登出專用解析器（第 2 輪審查 M1）。只能用在 POST /api/auth/logout，不取代 requireAuth。
 *
 * 背景：access cookie 只有 1 小時效期，過期後 requireAuth 一律 401，tokenVersion
 * 永遠遞增不了、7 天 extension token 繼續有效。所以先試 access token，版本不符
 * 或過期再試 refresh token（7 天）；任一通過就把 decoded 寫進 req.user，兩者皆
 * 失敗才 401。logout_pending 重試在 proxy 清掉兩個 cookie 後永遠不可能成功，
 * 這是已知限制（主登出路徑在 refresh cookie 有效期內都會成功）。
 *
 * 安全要點（第 2 輪辯論共識）：
 * - tokenVersion 直接查 DB（prisma.viewer.findUnique），不走
 *   getViewerAuthSnapshotById 的 600 秒快取：多實例退回記憶體快取時，剛撤銷的
 *   舊 token 可能在 10 分鐘內仍比對通過，重放就能把剛登入的新 session 再 bump
 *   掉一次。登出很少發生，DB 成本可忽略。
 * - 沒帶 tokenVersion 的 access token 視為不符（落到 refresh），不要照
 *   requireAuth 寬鬆放行：目前登入流程一律簽 tokenVersion，沒帶的只會是舊版
 *   簽發、早已過期的 token。
 * - refresh token 的比對照 refresh controller 的嚴格做法：undefined 視為不符。
 *   嚴格比對下，舊的已失效 refresh token 不能拿來亂 bump 別人的 tokenVersion。
 * - token 有 viewerId 但 DB 查無（帳號已刪或匿名化）視為不符，否則 logoutHandler
 *   的 prisma.viewer.update 會丟 P2025 變 500。
 * - req.user 放 refresh payload 時 tokenType 會是 "refresh"，logoutHandler 不檢查
 *   它，沒問題。
 */
async function checkLogoutTokenVersion(
  viewerId: string,
  tokenVersion: number | undefined
): Promise<boolean> {
  if (tokenVersion === undefined) return false;
  const viewer = await prisma.viewer.findUnique({
    where: { id: viewerId },
    select: { tokenVersion: true },
  });
  if (!viewer) return false;
  return viewer.tokenVersion === tokenVersion;
}

export async function resolveLogoutUser(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<Response | void> {
  try {
    const accessToken = req.cookies?.auth_token;
    if (typeof accessToken === "string" && accessToken) {
      const decoded = verifyAccessToken(accessToken);
      if (decoded) {
        const versionOk =
          !decoded.viewerId ||
          (await checkLogoutTokenVersion(decoded.viewerId, decoded.tokenVersion));
        if (versionOk) {
          (req as AuthRequest).user = decoded;
          return next();
        }
      }
    }

    const refreshToken = req.cookies?.refresh_token;
    if (typeof refreshToken === "string" && refreshToken) {
      const decoded = verifyRefreshToken(refreshToken);
      if (decoded) {
        const versionOk =
          !decoded.viewerId ||
          (await checkLogoutTokenVersion(decoded.viewerId, decoded.tokenVersion));
        if (versionOk) {
          (req as AuthRequest).user = decoded;
          return next();
        }
      }
    }

    return res.status(401).json({ error: "Unauthorized" });
  } catch {
    return res.status(500).json({ error: "Failed to resolve logout user" });
  }
}

/**
 * 限制僅 ADMIN_TWITCH_USER_IDS 白名單內的使用者可存取（需掛在 requireAuth 之後）。
 * Fail closed：白名單未設定或為空時拒絕所有人。
 * 白名單於每次請求時讀取，不在模組載入時固定。
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction): Response | void {
  const twitchUserId = (req as AuthRequest).user?.twitchUserId;
  const allowlist = env.adminTwitchUserIds;

  if (!twitchUserId || allowlist.length === 0 || !allowlist.includes(twitchUserId)) {
    return res.status(403).json({ error: "Forbidden" });
  }

  next();
}

export const __authMiddlewareTestables = {
  requireAuthHandler,
};
