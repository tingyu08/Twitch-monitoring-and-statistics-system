import { prisma } from "../../db/prisma";
import { env } from "../../config/env";
import { decryptToken } from "../../utils/crypto.utils";
import { logger } from "../../utils/logger";
import { omitUndefined } from "../../utils/omit-undefined";
import { warnUnknownImageHost } from "../../utils/image-host-warn";
import { hashLogId } from "../../utils/log-hash"; // streamerId/broadcasterId 不寫明文 log
import {
  BadRequestError,
  NotFoundError,
  TokenRevokedError,
  TwitchReauthRequiredError,
  TwitchUpstreamError,
} from "../../utils/errors";
import { markTokenInvalidIfCurrent } from "../../services/token-persistence";
import { refreshAndPersistToken, isRefreshTokenInvalidError } from "../../services/token-refresh";
import { twurpleAuthService } from "../../services/twurple-auth.service";
import { describeTwitchError } from "../../utils/twitch-auth-error";
import { API_TIMEOUT_MS, TimeoutError, withTimeout } from "../../utils/timeout.utils";
import {
  type CreateTemplateDto,
  type UpdateTemplateDto,
  templateService,
} from "./template.service";
import type { UpdateChannelInfoDto } from "./streamer-settings.schema";
import { AccountType, TokenStatus } from "../../types/db-values";
import { z } from "zod";
import { parseStoredScopes } from "../../utils/twitch-oauth.client";

// Helix 回應以 zod 寬鬆驗證（欄位缺失/型別異常降為預設值，
// 保留舊 || 預設行為；data 缺失視為空陣列）。
const looseString = z
  .string()
  .nullish()
  .catch(undefined)
  .transform((value) => value ?? "");
const channelInfoResponseSchema = z.object({
  data: z
    .array(
      z.object({
        title: looseString,
        game_id: looseString,
        game_name: looseString,
        tags: z
          .array(z.string())
          .nullish()
          .catch(undefined)
          .transform((value) => value ?? []),
        broadcaster_language: looseString,
      })
    )
    .nullish()
    .transform((value) => value ?? []),
});
const categorySearchResponseSchema = z.object({
  data: z
    .array(
      z.object({
        id: looseString,
        name: looseString,
        box_art_url: looseString,
      })
    )
    .nullish()
    .transform((value) => value ?? []),
});

export type { UpdateChannelInfoDto };

export interface ChannelInfo {
  title: string;
  gameId: string;
  gameName: string;
  tags: string[];
  language: string;
}

/**
 * 429 的 Retry-After 秒數。Helix 限流給 Ratelimit-Reset
 * （epoch 秒）而非 Retry-After，兩者都認，換算後夾在 1–60 秒；
 * 都沒有/不合法回 undefined（不送 header）。
 */
export function twitchRetryAfterMs(
  headers: Pick<Headers, "get"> | undefined,
  now = Date.now()
): number | undefined {
  const retryAfter = headers?.get("retry-after");
  let ms: number | undefined;
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    ms = Number(retryAfter.trim()) * 1000;
  } else if (retryAfter) {
    const at = Date.parse(retryAfter);
    if (!Number.isNaN(at)) ms = at - now;
  }
  if (ms === undefined) {
    const reset = headers?.get("ratelimit-reset");
    if (reset && /^\d+$/.test(reset.trim())) {
      ms = Number(reset.trim()) * 1000 - now;
    }
  }
  if (ms === undefined || Number.isNaN(ms)) return undefined;
  return Math.min(60_000, Math.max(1_000, ms));
}

export class StreamerSettingsService {
  private getChannelApiUrl(broadcasterId: string): string {
    return `https://api.twitch.tv/helix/channels?broadcaster_id=${broadcasterId}`;
  }

  private async getStreamerWithActiveToken(streamerId: string) {
    const streamer = await prisma.streamer.findUnique({
      where: { id: streamerId },
      select: {
        id: true,
        twitchUserId: true,
        twitchTokens: {
          where: { ownerType: AccountType.STREAMER, status: TokenStatus.ACTIVE },
          orderBy: { updatedAt: "desc" },
          take: 1,
          select: {
            id: true,
            accessToken: true,
            refreshToken: true,
            scopes: true,
          },
        },
      },
    });

    if (!streamer) {
      return null;
    }
    // 實況主存在但沒有 active token（已被標 invalid 或從未授權）
    // 代表需要重新登入 Twitch，不再回 null 讓 controller 誤報 404/500。
    const tokenRecord = streamer.twitchTokens[0];
    if (!tokenRecord) {
      logger.warn(
        "StreamerSettings",
        `No active token found for streamer ${hashLogId(streamerId)}`
      );
      throw new TwitchReauthRequiredError();
    }

    return {
      streamer,
      tokenRecord,
      broadcasterId: streamer.twitchUserId,
    };
  }

  private async executeChannelApiRequest(
    streamerId: string,
    tokenRecord: {
      id: string;
      accessToken: string;
      refreshToken: string | null;
    },
    broadcasterId: string,
    options: {
      method?: "GET" | "PATCH";
      body?: string;
    }
  ): Promise<Response> {
    let accessToken = decryptToken(tokenRecord.accessToken);

    const sendRequest = (token: string) =>
      fetch(this.getChannelApiUrl(broadcasterId), {
        method: options.method ?? "GET",
        headers: {
          "Client-Id": env.twitchClientId,
          Authorization: `Bearer ${token}`,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
        ...(options.body ? { body: options.body } : {}),
        // fetch 逾時，避免 handler 掛住約 300 秒
        signal: AbortSignal.timeout(10000),
      });

    // 只包 fetch 本身（網路/逾時→502 上游失敗）；
    // 解密/DB 錯誤不在此包，維持 500。
    const sendOrUpstreamError = async (token: string): Promise<Response> => {
      try {
        return await sendRequest(token);
      } catch (error) {
        throw new TwitchUpstreamError("Twitch API request failed", { cause: error });
      }
    };
    let response = await sendOrUpstreamError(accessToken);

    if (response.status === 401 && tokenRecord.refreshToken) {
      logger.info(
        "StreamerSettings",
        `Token expired for streamer ${hashLogId(streamerId)}, attempting refresh...`
      );
      // try 只包刷新。原本 try 同時包刷新與刷新後的重送，
      // 刷新成功、重送時網路錯誤也會被誤判成 token 失效。
      try {
        accessToken = await this.refreshAndSaveToken(tokenRecord.id, tokenRecord.refreshToken);
      } catch (refreshError) {
        // 期間被手動 REVOKED，下個請求本來就挑不到 ACTIVE，
        // 直接回重新授權 403，不當暫時失敗。
        if (refreshError instanceof TokenRevokedError) {
          throw new TwitchReauthRequiredError(
            "Token expired and refresh failed. Please re-authenticate."
          );
        }
        // 只有 refresh token 本身失效才標 INVALID（failureCount 直接寫滿，
        // 與 TokenValidationService.MAX_FAILURE_COUNT 一致，避免
        // getTokensNeedingRefresh 再撈到它）；暫時性失敗不改狀態。
        if (isRefreshTokenInvalidError(refreshError)) {
          logger.error("StreamerSettings", "Refresh token invalid, marking token invalid");
          // 世代守衛標記（列消失不拋 P2025 由 outcome
          // missing 承接）；別路徑已換新 pair（superseded）不標、
          // 回 generic 暫時錯誤，下個請求挑新 pair，不誤報重新授權。
          const outcome = await markTokenInvalidIfCurrent(
            tokenRecord.id,
            new Set([decryptToken(tokenRecord.refreshToken)]),
            3
          );
          if (outcome === "superseded") {
            throw new Error("Token expired and refresh failed. Please re-authenticate.");
          }
          // refresh token 已死 → 需重新授權（403 + code）。
          throw new TwitchReauthRequiredError(
            "Token expired and refresh failed. Please re-authenticate."
          );
        }
        logger.error("StreamerSettings", "Token refresh failed (transient):", refreshError);
        throw new Error("Token expired and refresh failed. Please re-authenticate.");
      }
      response = await sendOrUpstreamError(accessToken);
    }

    // 沒有 refresh token 可換、或換完 Twitch 仍回 401
    // （例如缺 channel:manage:broadcast scope），都只能靠重新登入解決。
    if (response.status === 401) {
      throw new TwitchReauthRequiredError();
    }

    return response;
  }

  /**
   * 內部方法：刷新 Token 並更新資料庫（2：共用 helper，
   * 避免兩邊各寫一份、其中一份漏寫 expiresAt）。
   */
  private async refreshAndSaveToken(
    tokenId: string,
    encryptedRefreshToken: string
  ): Promise<string> {
    const { accessToken } = await refreshAndPersistToken(tokenId, encryptedRefreshToken);
    return accessToken;
  }

  /**
   * 從 Twitch API 獲取實況主當前頻道設定
   */
  async getChannelInfo(streamerId: string): Promise<ChannelInfo | null> {
    const streamerData = await this.getStreamerWithActiveToken(streamerId);
    if (!streamerData) {
      logger.warn("StreamerSettings", `Streamer ${hashLogId(streamerId)} not found`);
      return null;
    }

    const response = await this.executeChannelApiRequest(
      streamerId,
      {
        id: streamerData.tokenRecord.id,
        accessToken: streamerData.tokenRecord.accessToken,
        refreshToken: streamerData.tokenRecord.refreshToken,
      },
      streamerData.broadcasterId,
      { method: "GET" }
    );

    if (!response.ok) {
      // 上游狀態映射 429/502，不再籠統 500。
      throw new TwitchUpstreamError(
        `Twitch API error: ${response.status}`,
        omitUndefined<{ upstreamStatus?: number; retryAfterMs?: number; cause?: unknown }>({
          upstreamStatus: response.status,
          retryAfterMs: twitchRetryAfterMs(response.headers),
        })
      );
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch (error) {
      // 讀 body 中斷/壞 JSON 是上游失敗，不是本站 500。
      throw new TwitchUpstreamError("Twitch API response unreadable", { cause: error });
    }
    const parsed = channelInfoResponseSchema.safeParse(raw);
    if (!parsed.success) {
      // 上游回應形狀異常是上游失敗（502），不偽裝成查無頻道（404）
      throw new TwitchUpstreamError("Twitch API response malformed");
    }
    const channel = parsed.data.data[0];

    if (!channel) {
      return null;
    }

    return {
      title: channel.title,
      gameId: channel.game_id,
      gameName: channel.game_name,
      tags: channel.tags,
      language: channel.broadcaster_language || "zh",
    };
  }

  /**
   * 更新實況主頻道設定到 Twitch
   */
  async updateChannelInfo(streamerId: string, data: UpdateChannelInfoDto): Promise<boolean> {
    const streamerData = await this.getStreamerWithActiveToken(streamerId);
    if (!streamerData) {
      throw new Error("Streamer not found or no valid token");
    }
    // 寫入需 channel:manage:broadcast（scope 拆分後觀眾 token 沒有）：
    // 先檢查，避免無謂刷新 token 後才被 Twitch 403。讀取不擋。
    const grantedScopes = parseStoredScopes(streamerData.tokenRecord.scopes);
    if (grantedScopes && !grantedScopes.includes("channel:manage:broadcast")) {
      throw new TwitchReauthRequiredError(
        "Missing channel:manage:broadcast scope - streamer authorization upgrade required"
      );
    }

    // Twitch API 要求的 body 格式
    const body: Record<string, unknown> = {};
    if (data.title !== undefined) body.title = data.title;
    if (data.gameId !== undefined) body.game_id = data.gameId;
    if (data.tags !== undefined) body.tags = data.tags;
    if (data.language !== undefined) body.broadcaster_language = data.language;

    const response = await this.executeChannelApiRequest(
      streamerId,
      {
        id: streamerData.tokenRecord.id,
        accessToken: streamerData.tokenRecord.accessToken,
        refreshToken: streamerData.tokenRecord.refreshToken,
      },
      streamerData.broadcasterId,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      }
    );

    if (!response.ok) {
      // 讀 error body 失敗不可蓋掉原本的 status 分類。
      const errorText = await response.text().catch(() => "");
      logger.error("StreamerSettings", "updateChannelInfo error:", errorText);
      // Twitch 對內容本身的 4xx（無效 tag / game_id / 標題等）
      // 包成 BadRequestError，controller 才能回 400 而不是 500。401/403（授權）
      // 與 429（限流）不是使用者輸入問題，維持一般錯誤。
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 401 &&
        response.status !== 403 &&
        response.status !== 429
      ) {
        throw new BadRequestError(
          `Twitch API error: ${response.status}`,
          "TWITCH_CHANNEL_UPDATE_REJECTED"
        );
      }
      // 401 已在 executeChannelApiRequest 轉 reauth；403/429/5xx 走上游映射
      // （403→502：本端點 403 已表非實況主/需重新登入，不可再表上游拒絕）。
      throw new TwitchUpstreamError(
        `Twitch API error: ${response.status}`,
        omitUndefined<{ upstreamStatus?: number; retryAfterMs?: number; cause?: unknown }>({
          upstreamStatus: response.status,
          retryAfterMs: twitchRetryAfterMs(response.headers),
        })
      );
    }

    return true;
  }

  /**
   * 搜尋遊戲分類
   *改用 app access token（`search/categories` 支援 app
   * token）。之前用任意一位使用者的 OAuth token，會消耗別人的 token 與
   * rate limit 額度，那筆 token 過期時所有人搜尋都靜默回空陣列。
   */
  async searchGames(
    query: string
  ): Promise<Array<{ id: string; name: string; boxArtUrl: string }>> {
    if (!query || query.length < 2) {
      return [];
    }

    let provider;
    try {
      provider = await twurpleAuthService.getAppAuthProvider();
    } catch (error) {
      // 上游/設定失敗不可偽裝成查無結果，丟錯讓前端顯示搜尋失敗
      logger.warn("StreamerSettings", "Missing Twitch credentials for game search", error);
      throw new Error("Game search unavailable");
    }

    const fetchCategories = (accessToken: string) =>
      fetch(
        `https://api.twitch.tv/helix/search/categories?query=${encodeURIComponent(query)}&first=10`,
        {
          // Helix 半開連線不可無限等待
          signal: AbortSignal.timeout(10000),
          headers: {
            // Client-Id 必須和 token 來自同一個 client，否則回 401。
            "Client-Id": twurpleAuthService.getClientId(),
            Authorization: "Bearer " + accessToken,
          },
        }
      );

    try {
      // 取 app token 無自有逾時（Twurple 底層 fetch 無 signal，
      // undici 預設約 300 秒），卡死遠超前端 search 30 秒。兩次都包
      // MEDIUM 10 秒（與 categories fetch 一致）；最壞
      // 10+10+10+10=40 秒超前端 30 秒，但 app token 無輪替傷害、
      // 前端 useGameSearch retry:false 不疊加重試，abort 後後端
      // 完成會快取 token 下次受益。withTimeout 不取消底層
      // TokenFetcher，晚到成功快取新 token 無害，晚到 rejection
      // 由 race 接住不外洩；底層卡住期間每次搜尋各等 10 秒失敗
      // 為殘餘。getAppAuthProvider 只本地 import/建構、不包。
      const { accessToken } = await withTimeout(
        provider.getAppAccessToken(),
        API_TIMEOUT_MS.MEDIUM,
        "Game search app token timed out"
      );
      let response = await fetchCategories(accessToken);

      if (response.status === 401) {
        // 強制換新一次再試；第二次 401 落下方 !ok 拋錯，不無限重試。
        const { accessToken: freshToken } = await withTimeout(
          provider.getAppAccessToken(true),
          API_TIMEOUT_MS.MEDIUM,
          "Game search forced app token refresh timed out"
        );
        response = await fetchCategories(freshToken);
      }

      if (!response.ok) {
        logger.warn("StreamerSettings", `Game search failed with status ${response.status}`);
        throw new Error(`Game search upstream error: ${response.status}`);
      }

      const parsed = categorySearchResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        // data 型別異常（非陣列/元素欄位非字串）不可偽裝成查無結果；
        // data 缺失/null 仍降為空清單（schema 的 nullish 寬鬆）。
        throw new Error("Game search upstream response malformed");
      }
      const games = parsed.data.data;
      return games.map((game) => {
        const boxArtUrl = game.box_art_url.replace("{width}", "52").replace("{height}", "72");
        // box art host 不在前端白名單時記 warn（只加 log、行為不變）
        warnUnknownImageHost("boxArt", boxArtUrl);
        return { id: game.id, name: game.name, boxArtUrl };
      });
    } catch (error) {
      // getAppAccessToken 失敗時 Twurple 錯誤含 token 端點 URL
      // （client_secret 明文），只記 name/statusCode。自家
      // TimeoutError 的 message 是固定字串、多記以分哪段逾時
      // （categories 的 AbortSignal 逾時 name 同為 TimeoutError，
      // 但非自家類別、不記其 message）。
      logger.warn("StreamerSettings", "Game search failed", {
        ...describeTwitchError(error),
        ...(error instanceof TimeoutError ? { message: error.message } : {}),
      });
      throw new Error("Game search unavailable");
    }
  }

  /**
   * 建立設定模板
   */
  async createTemplate(streamerId: string, data: CreateTemplateDto) {
    return templateService.create(streamerId, data);
  }

  /**
   * 取得實況主的所有模板
   */
  async getTemplates(streamerId: string) {
    return templateService.findAll(streamerId);
  }

  async updateTemplate(streamerId: string, templateId: string, data: UpdateTemplateDto) {
    const updated = await templateService.update(templateId, streamerId, data);
    if (!updated) {
      throw new NotFoundError("Template not found or permission denied", "TEMPLATE_NOT_FOUND");
    }

    return updated;
  }

  /**
   * 刪除模板
   */
  async deleteTemplate(streamerId: string, templateId: string) {
    const deleted = await templateService.delete(templateId, streamerId);
    if (!deleted) {
      throw new NotFoundError("Template not found or permission denied", "TEMPLATE_NOT_FOUND");
    }

    return true;
  }
}

export const streamerSettingsService = new StreamerSettingsService();
