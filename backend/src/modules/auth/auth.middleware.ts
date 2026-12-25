import { sendError } from "../../utils/error-response";
import type { Request, Response, NextFunction } from "express";
import {
  verifyAccessToken,
  verifyRefreshToken,
  type JWTPayload,
  type UserRole,
} from "../../utils/jwt.utils";
import { env } from "../../config/env";
// ZY 殘餘：tokenVersion 刻意繞過 snapshot 快取直查 DB（見下方說明），
// 1 處直查待後續批次評估抽 service；先以逐行 disable 標明。
// eslint-disable-next-line no-restricted-imports
import { prisma } from "../../db/prisma";
import { API_TIMEOUT_MS, withTimeout } from "../../utils/timeout.utils";
import { getViewerTokenVersion } from "../../services/viewer-auth-snapshot.service";
import { logger } from "../../utils/logger";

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
      return sendError(res, 401, "UNAUTHORIZED", "Unauthorized");
    }

    const decoded = verifyAccessToken(token);
    if (!decoded) {
      return sendError(res, 401, "AUTH_TOKEN_INVALID", "Invalid token");
    }

    // 驗證 tokenVersion（只對 Viewer 進行驗證）
    if (decoded.viewerId && decoded.tokenVersion !== undefined) {
      // 第 6 輪審查 AW：numeric key 直接查 DB tokenVersion、只存本機 60 秒，
      // 不再巢狀讀 600 秒 snapshot；登出 delete 會讓登出前 fill 失效，登出後
      // 的新請求不會合併到舊 fill。
      const currentVersion = await getViewerTokenVersion(decoded.viewerId);

      if (currentVersion === null || currentVersion !== decoded.tokenVersion) {
        return sendError(res, 401, "AUTH_TOKEN_INVALIDATED", "Token expired");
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
        return sendError(res, 403, "FORBIDDEN", "Forbidden");
      }
    }

    next();
  } catch (error) {
    // 第 6 輪審查 BX：JWT 驗證失敗走上面 decoded === null 的 401；會進到這裡
    // 的是 DB/快取等基礎設施例外。舊版吞成 401 且無 log，前端 useWebSocket
    // 收到 socket-token 401 就永久停止重連。改記 log 並回 503（可重試）。
    logger.error("AuthMiddleware", "requireAuth failed with unexpected error", error);
    return sendError(res, 503, "SERVICE_UNAVAILABLE", "Authentication service unavailable");
  }
}

type RequireAuthMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
) => Promise<Response | void>;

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
 *   getViewerTokenVersion 的 60 秒本機快取：多實例時其他實例的本機快取仍可能讓剛撤銷的
 *   舊 token 可能在 10 分鐘內仍比對通過，重放就能把剛登入的新 session 再 bump
 *   掉一次。登出很少發生，DB 成本可忽略。
 * - 沒帶 tokenVersion 的 access token 視為不符（落到 refresh），不要照
 *   requireAuth 寬鬆放行：目前登入流程一律簽 tokenVersion，沒帶的只會是舊版
 *   簽發、早已過期的 token。
 * - refresh token 的比對照 refresh controller 的嚴格做法：undefined 視為不符。
 *   嚴格比對下，舊的已失效 refresh token 不能拿來亂 bump 別人的 tokenVersion。
 * - token 有 viewerId 但 DB 查無（帳號已刪或匿名化）視為不符，否則登出交易
 *   （logout.service 的版本條件 updateMany）count=0 仍回 200 清 cookie，
 *   streamer token 卻不會被刪，登出形同未撤銷。
 * - req.user 放 refresh payload 時 tokenType 會是 "refresh"，logoutHandler 不檢查
 *   它，沒問題。
 */
async function checkLogoutTokenVersion(
  viewerId: string,
  tokenVersion: number | undefined
): Promise<boolean> {
  if (tokenVersion === undefined) return false;
  // AAA：有界逾時，但刻意用 LONG 不用 SHORT——前端 logout proxy
  // 4 秒就 abort，後端原本會在 DB 慢 5–30 秒時仍跑完並補上撤銷
  // （交易帶版本條件、晚到也安全）；SHORT 會丟掉這次撤銷，只能靠
  // 同瀏覽器 logout_pending 重試。LONG 防永久掛住，也符合
  // pool-config「唯讀 30 秒大於 lock_timeout 20 秒」設計。
  // 逾時 throw 維持 resolveLogoutUser 既有 500、不 fallthrough 試
  // refresh、更不可回 false：false 落到 401，proxy 把 401 當先前
  // 已撤銷回 200 清 cookie，使用者看到登出成功但什麼都沒撤銷。
  const viewer = await withTimeout(
    prisma.viewer.findUnique({
      where: { id: viewerId },
      select: { tokenVersion: true },
    }),
    API_TIMEOUT_MS.LONG,
    "checkLogoutTokenVersion timed out"
  );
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

    return sendError(res, 401, "UNAUTHORIZED", "Unauthorized");
  } catch (error) {
    // 第 6 輪審查 BX：補 log，不再無聲回 500
    logger.error("AuthMiddleware", "resolveLogoutUser failed", error);
    return sendError(res, 500, "INTERNAL_ERROR", "Failed to resolve logout user");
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
    return sendError(res, 403, "FORBIDDEN", "Forbidden");
  }

  next();
}

export const __authMiddlewareTestables = {
  requireAuthHandler,
};
