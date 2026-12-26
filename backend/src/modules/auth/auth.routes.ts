import { sendError } from "../../utils/error-response";
import { Router } from "express";
import { AuthController, clearAuthCookies } from "./auth.controller";
import { runLogoutTransaction } from "./logout.service";
import { requireAuth, resolveLogoutUser, type AuthRequest } from "./auth.middleware";
import type { Response } from "express";
import { resolveGrantedScopes, resolveMeProfile } from "./me-profile.service";
import { getFollowedChannels } from "../../services/viewer-followed-channels.service";
import { logger } from "../../utils/logger";
import { hasValidConsent } from "../../services/privacy-consent.service";
import { webSocketGateway } from "../../services/websocket.gateway";
import { revokeTwitchTokensBestEffort } from "../../services/twitch-token-revocation";
import {
  getViewerAuthSnapshotById,
  refreshViewerAuthSnapshot,
} from "../../services/viewer-auth-snapshot.service";
import { exchangeLimiter, logoutLimiter, refreshLimiter } from "./auth-rate-limit";
import { exchangeBodySchema } from "./auth.schema";
import { validateRequest } from "../../middlewares/validate.middleware";
import { noCache } from "../../middlewares/cache-control.middleware";

// 建立 AuthController 實例
const authController = new AuthController();

// OAuth 路由（公開）
const oauthRouter = Router();
oauthRouter.get("/login", authController.login);
oauthRouter.get("/callback", authController.twitchCallback);
oauthRouter.post(
  "/exchange",
  exchangeLimiter,
  validateRequest({ body: exchangeBodySchema }),
  authController.exchange
);

// API 路由（需要認證）
const apiRouter = Router();
apiRouter.get("/me", requireAuth(), noCache, getMeHandler); // 身分資料不可進瀏覽器快取
// 登出不掛 requireAuth。access cookie 1 小時過期後 requireAuth
// 一律 401，tokenVersion 遞增不了、7 天 extension token 繼續有效。
// resolveLogoutUser 先試 access、再試 refresh（7 天），任一通過即可登出。
apiRouter.post("/logout", logoutLimiter, resolveLogoutUser, logoutHandler);
apiRouter.post("/refresh", refreshLimiter, authController.refresh);
// WebSocket 專用短效 token（60 秒，每次重連重新取）。
// 走 /api/auth 掛載點，共用 apiLimiter（100/15min/viewer session）。
apiRouter.post("/socket-token", requireAuth(), authController.getSocketToken);

// Handler 函數（保留原有函數供測試使用）
// profile（me-profile.service）與 consent 依序 await，不可合併
// Promise.all：streamer 查詢失敗時不可再查 snapshot/啟動預熱。
async function resolveViewerConsent(viewerId: string | undefined) {
  if (!viewerId) {
    return { consentedAt: null as string | null, consentVersion: null as number | null };
  }

  const viewerRecord = await getViewerAuthSnapshotById(viewerId);

  // 同意無效（舊版自動寫入）時時間回 null，設定頁不顯示舊日期。
  const valid = hasValidConsent(viewerRecord?.consentedAt, viewerRecord?.consentVersion);
  const consentedAt =
    valid && viewerRecord?.consentedAt ? new Date(viewerRecord.consentedAt).toISOString() : null;
  const consentVersion = valid ? (viewerRecord?.consentVersion ?? null) : null;

  return { consentedAt, consentVersion };
}

export async function getMeHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { displayName, avatarUrl, channelUrl } = await resolveMeProfile(req.user);

    // JWT 一律 role "streamer" 帶 viewerId，舊條件
    // role === "viewer" 永遠不成立，consentedAt/consentVersion 永遠回 JWT 裡的舊值。
    const viewerId = req.user?.viewerId;
    const { consentedAt, consentVersion } = await resolveViewerConsent(viewerId);

    if (viewerId) {
      // 優化：預熱 channels 快取，讓使用者進入 dashboard 時資料已經準備好
      // 使用 Promise 但不等待，讓它在背景執行，不阻塞回應
      getFollowedChannels(viewerId)
        .then(() => {
          // info log 不帶 viewerId，只記事件
          logger.info("AuthAPI", "Preheated channels cache");
        })
        .catch((err) => {
          logger.warn("AuthAPI", "Failed to preheat channels cache:", err);
        });
    }

    const grantedScopes = await resolveGrantedScopes(req.user?.streamerId);

    const response = {
      grantedScopes,
      streamerId: req.user?.streamerId,
      viewerId: req.user?.viewerId,
      twitchUserId: req.user?.twitchUserId,
      displayName,
      avatarUrl,
      channelUrl,
      role: req.user?.role,
      // 有 viewerId 時以 DB snapshot 為準（撤回同意不退回 JWT 舊值）
      consentedAt: viewerId ? consentedAt : (req.user?.consentedAt ?? null),
      consentVersion: viewerId ? consentVersion : (req.user?.consentVersion ?? null),
    };

    res.json(response);
  } catch (error) {
    // 補 log，不再無聲回 500
    logger.error("AuthAPI", "GET /me failed", error);
    sendError(res, 500, "INTERNAL_ERROR", "Failed to load user profile");
  }
}

export async function logoutHandler(req: AuthRequest, res: Response): Promise<void> {
  const viewerId = req.user?.viewerId;
  let encryptedTokens: string[];
  let updatedTwitchUserId: string | null;

  try {
    // 登出交易（tokenVersion 遞增、刪 refresh family、刪 twitch_tokens）
    // 在 logout.service；handler 只做 HTTP 層。tx 失敗回 500 且不先清
    // cookie，refresh cookie 還能重試。
    ({ encryptedTokens, updatedTwitchUserId } = await runLogoutTransaction({
      viewerId,
      streamerId: req.user?.streamerId,
      tokenVersion: req.user?.tokenVersion,
    }));
  } catch (error) {
    logger.error("AuthAPI", "Logout transaction failed", error);
    sendError(res, 500, "INTERNAL_ERROR", "Logout failed");
    return;
  }

  if (viewerId && updatedTwitchUserId) {
    refreshViewerAuthSnapshot(viewerId, [updatedTwitchUserId]);
    try {
      webSocketGateway.disconnectViewerSockets(viewerId);
    } catch (err) {
      logger.warn("AuthAPI", "Failed to disconnect viewer sockets on logout:", err);
    }
  }

  clearAuthCookies(res);
  res.json({ message: "Logged out successfully" });

  await revokeTwitchTokensBestEffort(encryptedTokens).catch((err) => {
    logger.warn("AuthAPI", "Failed to revoke Twitch tokens on logout:", err);
  });
}

// 匯出路由和函數供測試使用
export { requireAuth };
export const oauthRoutes = oauthRouter;
export const apiRoutes = apiRouter;
