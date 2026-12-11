import { Router } from "express";
import { AuthController, clearAuthCookies } from "./auth.controller";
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
} from "../viewer/viewer-auth-snapshot.service";
import { exchangeLimiter, refreshLimiter } from "./auth-rate-limit";
import { exchangeBodySchema } from "./auth.schema";
import { validateRequest } from "../../middlewares/validate.middleware";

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
apiRouter.get("/me", requireAuth(), getMeHandler);
// 第 2 輪審查 M1：登出不掛 requireAuth。access cookie 1 小時過期後 requireAuth
// 一律 401，tokenVersion 遞增不了、7 天 extension token 繼續有效。
// resolveLogoutUser 先試 access、再試 refresh（7 天），任一通過即可登出。
apiRouter.post("/logout", resolveLogoutUser, logoutHandler);
apiRouter.post("/refresh", refreshLimiter, authController.refresh);
// 第 2 輪審查 H1：WebSocket 專用短效 token（60 秒，每次重連重新取）。
// 走 /api/auth 掛載點，共用 apiLimiter（100/15min/viewer session）。
apiRouter.post("/socket-token", requireAuth(), authController.getSocketToken);

// Handler 函數（保留原有函數供測試使用）
export async function getMeHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    let consentedAt: string | null = null;
    let consentVersion: number | null = null;

    // 第 4 輪審查 X：JWT 一律 role "streamer" 帶 viewerId，舊條件
    // role === "viewer" 永遠不成立，consentedAt/consentVersion 永遠回 JWT 裡的舊值。
    if (req.user?.viewerId) {
      const viewerRecord = await getViewerAuthSnapshotById(req.user.viewerId);

      // snapshot 經 Redis 快取 JSON 化後 consentedAt 會是字串，不能直接 .toISOString()
      consentedAt = viewerRecord?.consentedAt
        ? new Date(viewerRecord.consentedAt).toISOString()
        : null;
      consentVersion = viewerRecord?.consentVersion ?? null;

      // P1 優化：預熱 channels 快取，讓使用者進入 dashboard 時資料已經準備好
      // 使用 Promise 但不等待，讓它在背景執行，不阻塞回應
      getFollowedChannels(req.user.viewerId)
        .then(() => {
          logger.info("AuthAPI", `Preheated channels cache for viewer ${req.user.viewerId}`);
        })
        .catch((err) => {
          logger.warn("AuthAPI", "Failed to preheat channels cache:", err);
        });
    }

    const response = {
      streamerId: req.user?.streamerId,
      viewerId: req.user?.viewerId,
      twitchUserId: req.user?.twitchUserId,
      displayName: req.user?.displayName,
      avatarUrl: req.user?.avatarUrl,
      channelUrl: req.user?.channelUrl,
      role: req.user?.role,
      consentedAt: consentedAt ?? req.user?.consentedAt ?? null,
      consentVersion: consentVersion ?? req.user?.consentVersion ?? null,
    };

    res.json(response);
  } catch {
    res.status(500).json({ error: "Failed to load user profile" });
  }
}

export async function logoutHandler(req: AuthRequest, res: Response): Promise<void> {
  clearAuthCookies(res);

  // 只要 JWT 帶有 viewerId（不論 role），就遞增 tokenVersion 讓既有 JWT 全部失效。
  // 目前登入流程簽發的 JWT 一律是 role "streamer" 並帶 viewerId，因此不能依 role 判斷。
  if (req.user?.viewerId) {
    const updatedViewer = await prisma.viewer.update({
      where: { id: req.user.viewerId },
      data: { tokenVersion: { increment: 1 } },
      select: { twitchUserId: true },
    });

    refreshViewerAuthSnapshot(req.user.viewerId, [updatedViewer.twitchUserId]);

    // 第 2 輪審查 H1：登出後已開的 socket 也要斷線，否則 tokenVersion 失效了
    // 還繼續收 viewer 房間的事件（經 Redis adapter 也有效）。
    try {
      webSocketGateway.disconnectViewerSockets(req.user.viewerId);
    } catch (err) {
      logger.warn("AuthAPI", "Failed to disconnect viewer sockets on logout:", err);
    }
  }

  // 刪 DB 列之前先查出加密 accessToken，res.json 之後再向 Twitch 撤銷（M1）。
  // select 的 where 條件必須和 deleteMany 完全一致。Twitch 刷新 token 對
  // confidential client 不過期，只刪 DB 列不夠，Twitch 端也要失效。
  let encryptedTokens: string[] = [];
  if (req.user?.role === "viewer" && req.user.viewerId) {
    const rows = await prisma.twitchToken.findMany({
      where: { viewerId: req.user.viewerId },
      select: { accessToken: true },
    });
    encryptedTokens = rows.map((row) => row.accessToken);
    await prisma.twitchToken.deleteMany({
      where: { viewerId: req.user.viewerId },
    });
  } else if (req.user?.role === "streamer" && req.user.streamerId) {
    const rows = await prisma.twitchToken.findMany({
      where: { streamerId: req.user.streamerId },
      select: { accessToken: true },
    });
    encryptedTokens = rows.map((row) => row.accessToken);
    await prisma.twitchToken.deleteMany({
      where: { streamerId: req.user.streamerId },
    });
  }

  res.json({ message: "Logged out successfully" });

  // 回應已送出；撤銷是 best-effort（Twitch 卡住有 5 秒逾時，函式本身不 reject），
  // 失敗不影響登出結果。await 而不用 void：保留測試可觀測性；外層再包 catch，
  // 防範未來有人改壞 revoke 讓它 reject 時，Express 5 的 error handler 在
  // header 已送出時直接 destroy socket。
  await revokeTwitchTokensBestEffort(encryptedTokens).catch((err) => {
    logger.warn("AuthAPI", "Failed to revoke Twitch tokens on logout:", err);
  });
}

// 匯出路由和函數供測試使用
export { requireAuth };
export const oauthRoutes = oauthRouter;
export const apiRoutes = apiRouter;
