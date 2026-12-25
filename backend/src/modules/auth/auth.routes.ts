import { sendError } from "../../utils/error-response";
import { Router } from "express";
import { AuthController, clearAuthCookies } from "./auth.controller";
import { runLogoutTransaction } from "./logout.service";
import { requireAuth, resolveLogoutUser, type AuthRequest } from "./auth.middleware";
import type { Response } from "express";
import { prisma } from "../../db/prisma";
import { getFollowedChannels } from "../viewer/viewer.service";
import { logger } from "../../utils/logger";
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
apiRouter.get("/me", requireAuth(), noCache, getMeHandler); // PS：身分資料不可進瀏覽器快取
// 第 2 輪審查 M1：登出不掛 requireAuth。access cookie 1 小時過期後 requireAuth
// 一律 401，tokenVersion 遞增不了、7 天 extension token 繼續有效。
// resolveLogoutUser 先試 access、再試 refresh（7 天），任一通過即可登出。
apiRouter.post("/logout", logoutLimiter, resolveLogoutUser, logoutHandler);
apiRouter.post("/refresh", refreshLimiter, authController.refresh);
// 第 2 輪審查 H1：WebSocket 專用短效 token（60 秒，每次重連重新取）。
// 走 /api/auth 掛載點，共用 apiLimiter（100/15min/viewer session）。
apiRouter.post("/socket-token", requireAuth(), authController.getSocketToken);

// Handler 函數（保留原有函數供測試使用）
// XA：getMeHandler 拆分（complexity 豁免）。兩個 helper 依序 await，
// 不可合併 Promise.all：streamer 查詢失敗時不可再查 snapshot/啟動預熱。
async function resolveStreamerProfile(user: AuthRequest["user"]) {
  let displayName = user?.displayName;
  let avatarUrl = user?.avatarUrl;
  let channelUrl = user?.channelUrl;

  // US：displayName/avatarUrl/channelUrl 是登入時寫進 JWT 的快取副本，
  // refresh 又把舊 claims 原樣重簽延 7 天，改名/換頭像後永不過期。
  // 比照 consentedAt 以 DB 為準；查無 streamer 列才退回 JWT 值。
  // channelUrl 由 channels.channelName 組（改名同步只更新 channelName，
  // channelUrl 欄位本身也會是舊值）。
  if (user?.streamerId) {
    const [streamerRecord, ownChannel] = await Promise.all([
      prisma.streamer.findUnique({
        where: { id: user.streamerId },
        select: { displayName: true, avatarUrl: true },
      }),
      user.twitchUserId
        ? prisma.channel.findFirst({
            where: { streamerId: user.streamerId, twitchChannelId: user.twitchUserId },
            select: { channelName: true },
          })
        : Promise.resolve(null),
    ]);
    if (streamerRecord) {
      displayName = streamerRecord.displayName;
      avatarUrl = streamerRecord.avatarUrl ?? "";
    }
    if (ownChannel) {
      channelUrl = `https://www.twitch.tv/${ownChannel.channelName}`;
    }
  }

  return { displayName, avatarUrl, channelUrl };
}

async function resolveViewerConsent(viewerId: string | undefined) {
  if (!viewerId) {
    return { consentedAt: null as string | null, consentVersion: null as number | null };
  }

  const viewerRecord = await getViewerAuthSnapshotById(viewerId);

  // snapshot 經 Redis 快取 JSON 化後 consentedAt 會是字串，不能直接 .toISOString()
  const consentedAt = viewerRecord?.consentedAt
    ? new Date(viewerRecord.consentedAt).toISOString()
    : null;
  const consentVersion = viewerRecord?.consentVersion ?? null;

  return { consentedAt, consentVersion };
}

export async function getMeHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { displayName, avatarUrl, channelUrl } = await resolveStreamerProfile(req.user);

    // 第 4 輪審查 X：JWT 一律 role "streamer" 帶 viewerId，舊條件
    // role === "viewer" 永遠不成立，consentedAt/consentVersion 永遠回 JWT 裡的舊值。
    const viewerId = req.user?.viewerId;
    const { consentedAt, consentVersion } = await resolveViewerConsent(viewerId);

    if (viewerId) {
      // P1 優化：預熱 channels 快取，讓使用者進入 dashboard 時資料已經準備好
      // 使用 Promise 但不等待，讓它在背景執行，不阻塞回應
      getFollowedChannels(viewerId)
        .then(() => {
          // 第 6 輪審查 DP：info log 不帶 viewerId，只記事件
          logger.info("AuthAPI", "Preheated channels cache");
        })
        .catch((err) => {
          logger.warn("AuthAPI", "Failed to preheat channels cache:", err);
        });
    }

    const response = {
      streamerId: req.user?.streamerId,
      viewerId: req.user?.viewerId,
      twitchUserId: req.user?.twitchUserId,
      displayName,
      avatarUrl,
      channelUrl,
      role: req.user?.role,
      // QN：有 viewerId 時以 DB snapshot 為準（撤回同意不退回 JWT 舊值）
      consentedAt: viewerId ? consentedAt : (req.user?.consentedAt ?? null),
      consentVersion: viewerId ? consentVersion : (req.user?.consentVersion ?? null),
    };

    res.json(response);
  } catch (error) {
    // 第 6 輪審查 BX：補 log，不再無聲回 500
    logger.error("AuthAPI", "GET /me failed", error);
    sendError(res, 500, "INTERNAL_ERROR", "Failed to load user profile");
  }
}

export async function logoutHandler(req: AuthRequest, res: Response): Promise<void> {
  const viewerId = req.user?.viewerId;
  let encryptedTokens: string[];
  let updatedTwitchUserId: string | null;

  try {
    // ZS：登出交易（tokenVersion 遞增、刪 refresh family、刪 twitch_tokens）
    // 在 logout.service；handler 只做 HTTP 層。tx 失敗回 500 且不先清
    // cookie，refresh cookie 還能重試（AY）。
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
