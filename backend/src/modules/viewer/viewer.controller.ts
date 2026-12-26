import { z } from "zod";

import { sendError } from "../../utils/error-response";
import { gameStatsSchema, viewerTrendPointSchema } from "../streamer/streamer.types";
import { viewerChannelStatsResponseSchema } from "./viewer.types";
import type { Response } from "express";
import { readEnv } from "../../config/env-schema";
import {
  recordConsent,
  getChannelStats,
  getFollowedChannels,
  MAX_FOLLOWED_CHANNELS_RETURNED,
} from "./viewer.service";
import type { AuthRequest } from "../auth/auth.middleware";
import type { ConsentDto } from "./viewer.schema";
import { logger } from "../../utils/logger";
import { omitUndefined } from "../../utils/omit-undefined";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../../utils/cache-manager";
import { CacheTags, MAX_STATS_RANGE_DAYS } from "../../constants";
import { getSingleStringValue, getStringWithDefault } from "../../utils/request-values";
import { getChannelGameStatsAndViewerTrendsForRange } from "../streamer/streamer.service";
import {
  getViewerMessageStats,
  viewerMessageStatsResultSchema,
} from "./viewer-message-stats.service";
import { parseStatsDate } from "../../utils/iso-date";
import { CURRENT_CONSENT_VERSION } from "../../services/privacy-consent.service";
import { triggerFollowSyncAfterConsent } from "../../services/follow-sync.service";
import { privacyConsentService } from "../../services/privacy-consent.service";
import { maskChannelStats, maskMessageStats } from "../../services/privacy-masking.service";
import { BffTimeoutError, ChannelStatsUnavailableError } from "../../utils/errors";

// BFF 慢查詢門檻：低於此不記慢查詢 log，避免正常延遲洗版（可用 env 調整）
const BFF_SLOW_QUERY_THRESHOLD_MS = readEnv("BFF_SLOW_QUERY_THRESHOLD_MS");

// channel-detail 查詢參數解析自 getChannelDetailAll
// 抽出（純搬移）。自訂範圍下 days 仍解析回傳但不驗證（原行為：
// days=abc 加合法日期可通過，service 收到 NaN 的 days）；錯誤訊息
// 與檢查順序不變。不呼叫 Date.now()、不碰 res。
type ChannelDetailRangeParams =
  | { error: string }
  | { error: null; days: number; customStart: Date | undefined; customEnd: Date | undefined };

function parseChannelDetailRangeParams(req: AuthRequest): ChannelDetailRangeParams {
  // 解析查詢參數：，自訂範圍必須傳 startDate/endDate，
  // 只傳 days 會把過去範圍顯示成最近 N 天。
  const daysRaw = getStringWithDefault(req.query.days, "30");
  const days = /^\d+$/.test(daysRaw) ? parseInt(daysRaw, 10) : NaN;
  const startDateQuery = getSingleStringValue(req.query.startDate);
  const endDateQuery = getSingleStringValue(req.query.endDate);
  let customStart: Date | undefined;
  let customEnd: Date | undefined;
  if (startDateQuery || endDateQuery) {
    if (!startDateQuery || !endDateQuery) {
      return { error: "startDate and endDate are both required" };
    }
    // 格式 + 年份範圍驗證（0000/9999 年送進 PostgreSQL
    // 會報錯，先前 BFF 會以 200 + 子結果全 null 掩蓋參數錯誤）。
    const parsedStart = parseStatsDate(startDateQuery);
    const parsedEnd = parseStatsDate(endDateQuery);
    if (!parsedStart || !parsedEnd) {
      return { error: "Invalid date format. Use YYYY-MM-DD" };
    }
    customStart = parsedStart;
    customEnd = parsedEnd;
    if (customStart > customEnd) {
      return { error: "startDate must be before endDate" };
    }
    if ((customEnd.getTime() - customStart.getTime()) / 86400000 > MAX_STATS_RANGE_DAYS) {
      return { error: "Date range must not exceed 365 days" };
    }
  } else if (isNaN(days) || days < 1 || days > MAX_STATS_RANGE_DAYS) {
    return { error: "days must be between 1 and 365" };
  }
  return { error: null, days, customStart, customEnd };
}

export class ViewerController {
  private readonly BFF_TIMEOUT_MS = 10000;
  public consent = async (req: AuthRequest<ConsentDto>, res: Response) => {
    // 登入簽發的 JWT 一律 role "streamer" 並帶 viewerId，
    // 要求 role === "viewer" 會讓 consent 永遠 403。比照 getChannelStats，
    // 只要求 viewerId（路由層 requireAuth(["viewer"]) 已放行 streamer super role）。
    if (!req.user || !req.user.viewerId) {
      return sendError(res, 403, "FORBIDDEN", "Forbidden");
    }

    const { consented, consentVersion } = req.body ?? {};

    if (!consented) {
      return sendError(res, 400, "BAD_REQUEST", "consent is required");
    }

    // client 帶的版本只作新鮮度檢查：與現行不符代表看到的是舊
    // 文案，回 409 請重新整理，不把舊版本存進同意紀錄。
    if (consentVersion !== undefined && consentVersion !== CURRENT_CONSENT_VERSION) {
      return sendError(res, 409, "CONSENT_VERSION_STALE", "Consent version is outdated");
    }
    const updated = await recordConsent(
      req.user.viewerId,
      omitUndefined<{ ipAddress?: string; userAgent?: string }>({
        ipAddress: req.ip,
        userAgent: req.get?.("User-Agent"),
      })
    );
    void triggerFollowSyncAfterConsent(req.user.viewerId);
    return res.json({
      viewerId: updated.id,
      consentedAt: updated.consentedAt,
      consentVersion: updated.consentVersion,
    });
  };

  public getChannelStats = async (req: AuthRequest, res: Response) => {
    const requestStart = Date.now(); // 效能監控起點

    // 只要有 viewerId 即可 (Auth Middleware 已經檢查過權限了)
    if (!req.user || !req.user.viewerId) {
      return sendError(res, 403, "FORBIDDEN", "Forbidden: No viewer profile");
    }

    const channelId = getSingleStringValue(req.params.channelId);

    if (!channelId) {
      return sendError(res, 400, "BAD_REQUEST", "Channel ID is required");
    }

    // 解析時間參數：優先使用 startDate/endDate，否則使用 days
    let startDate: Date | undefined;
    let endDate: Date | undefined;
    let days: number | undefined;

    const startDateQuery = getSingleStringValue(req.query.startDate);
    const endDateQuery = getSingleStringValue(req.query.endDate);

    if (startDateQuery || endDateQuery) {
      // 只傳一邊比照 channel-detail 回 400，不再靜默退回
      // days；格式與年份範圍一律用 parseStatsDate 驗證，負年份/超大年份
      // 等 JS 可解析但 PostgreSQL 不接受的值不再變 500。
      if (!startDateQuery || !endDateQuery) {
        return sendError(res, 400, "BAD_REQUEST", "startDate and endDate are both required");
      }
      const parsedStart = parseStatsDate(startDateQuery);
      const parsedEnd = parseStatsDate(endDateQuery);
      if (!parsedStart || !parsedEnd) {
        return sendError(res, 400, "BAD_REQUEST", "Invalid date format. Use YYYY-MM-DD");
      }
      startDate = parsedStart;
      endDate = parsedEnd;
      if (startDate > endDate) {
        return sendError(res, 400, "BAD_REQUEST", "startDate must be before endDate");
      }
      // 自訂範圍沒有上限會讓 service 的逐日填補迴圈與
      // 快取寫入爆炸（?startDate=0001-01-01&endDate=9999-12-31 約 365 萬筆）。
      // 先正規化到 UTC 午夜再算差距（service 也是這樣正規化，原始 Date
      // 直接比會在跨日時差一邊）；上限與 days 參數一致。
      const normalizedStart = new Date(startDate);
      normalizedStart.setUTCHours(0, 0, 0, 0);
      const normalizedEnd = new Date(endDate);
      normalizedEnd.setUTCHours(0, 0, 0, 0);
      if ((normalizedEnd.getTime() - normalizedStart.getTime()) / 86400000 > MAX_STATS_RANGE_DAYS) {
        return sendError(res, 400, "BAD_REQUEST", "Date range must not exceed 365 days");
      }
    } else {
      // 與 revenue 一致的純數字嚴格驗證（1e3/7.9/30abc 不夾值）
      const daysRaw = getStringWithDefault(req.query.days, "30");
      days = /^\d+$/.test(daysRaw) ? parseInt(daysRaw, 10) : NaN;
      if (isNaN(days) || days < 1 || days > MAX_STATS_RANGE_DAYS) {
        return sendError(res, 400, "BAD_REQUEST", "days must be between 1 and 365");
      }
    }

    try {
      const [stats, settings] = await Promise.all([
        getChannelStats(req.user.viewerId, channelId, days, startDate, endDate),
        privacyConsentService.getCollectSettings(req.user.viewerId),
      ]);
      // 頻道不存在回 404（service 已不快取），不再回 200 假零資料。
      if (stats.channel === null) {
        return sendError(res, 404, "CHANNEL_NOT_FOUND", "Channel not found");
      }

      // 效能監控：僅記錄慢查詢 (> 200ms)
      const duration = Date.now() - requestStart;
      if (duration > 200) {
        logger.warn("ViewerAPI", `查詢偏慢：頻道 ${channelId} 耗時 ${duration}ms`);
      }

      return res.json(maskChannelStats(stats, settings));
    } catch (err) {
      logger.error("ViewerAPI", "取得觀眾統計失敗", err);
      return sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
    }
  };

  public getChannels = async (req: AuthRequest, res: Response) => {
    if (!req.user || !req.user.viewerId) {
      return sendError(res, 403, "FORBIDDEN", "Forbidden");
    }

    try {
      // 獲取用戶追蹤的頻道 (真實資料)；live=true 只回直播中
      // （前端輪詢用，整份清單改每 5 分鐘抓一次）
      const liveOnly = getSingleStringValue(req.query.live) === "true";
      const channels = await getFollowedChannels(req.user.viewerId, { liveOnly });
      // 截斷標示（恰好達上限也會設，屬可接受誤報；JSON 合約不變）
      if (channels.length >= MAX_FOLLOWED_CHANNELS_RETURNED) {
        res.setHeader("X-Truncated", "true");
      }
      return res.json(channels);
    } catch (err) {
      logger.error("ViewerAPI", "取得觀眾頻道列表失敗", err);
      return sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
    }
  };

  /**
   * BFF Endpoint: 聚合詳細頁所需的所有資料
   * 一次 API 呼叫返回：channelStats + messageStats + gameStats + viewerTrends
   */
  public getChannelDetailAll = async (req: AuthRequest, res: Response) => {
    const requestStart = Date.now();

    if (!req.user?.viewerId) {
      return sendError(res, 403, "FORBIDDEN", "Forbidden: No viewer profile");
    }

    const channelId = getSingleStringValue(req.params.channelId);
    if (!channelId) {
      return sendError(res, 400, "BAD_REQUEST", "Channel ID is required");
    }

    const rangeParams = parseChannelDetailRangeParams(req);
    if (rangeParams.error !== null) {
      return sendError(res, 400, "BAD_REQUEST", rangeParams.error);
    }
    const { days, customStart, customEnd } = rangeParams;

    const viewerId = req.user.viewerId;

    // 快取鍵用正規化日期，不用原始 query 字串，
    // 免得日後放寬格式時出現 key 碎片化。
    const cacheKey =
      customStart && customEnd
        ? `channel-detail-all:${viewerId}:${channelId}:custom:${customStart
            .toISOString()
            .slice(0, 10)}:${customEnd.toISOString().slice(0, 10)}`
        : `channel-detail-all:${viewerId}:${channelId}:${days}d`;
    const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);
    // 只有本請求的 factory 真的執行時才會被設定；commitFill 用的也是本請求的 options。
    let hasPartialFailure = false;

    try {
      const result = await cacheManager.getOrSetWithTags(
        cacheKey,
        async () => {
          // 日期範圍：自訂用起訖日；滾動視窗為今天 UTC 往前 days-1 天，
          // 與 getChannelStats 的正規化一致，遊戲/趨勢不再桶成 7/30/90。
          const endDate = customEnd ? new Date(customEnd) : new Date();
          if (!customEnd) endDate.setUTCHours(0, 0, 0, 0);
          const startDate = customStart
            ? new Date(customStart)
            : new Date(endDate.getTime() - (days - 1) * 86400000);
          const endExclusive = new Date(endDate.getTime() + 86400000);

          const queryPromise = Promise.allSettled([
            getChannelStats(viewerId, channelId, days, customStart, customEnd),
            getViewerMessageStats(
              viewerId,
              channelId,
              startDate.toISOString(),
              endDate.toISOString()
            ),
            getChannelGameStatsAndViewerTrendsForRange(channelId, startDate, endExclusive),
          ]);

          let timeoutId: NodeJS.Timeout | undefined;
          const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => reject(new BffTimeoutError()), this.BFF_TIMEOUT_MS);
            timeoutId.unref?.();
          });

          const [channelStatsResult, messageStatsResult, analyticsResult] = await Promise.race([
            queryPromise,
            timeoutPromise,
          ]).finally(() => {
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
          });

          // 提取成功的結果
          const channelStats =
            channelStatsResult.status === "fulfilled" ? channelStatsResult.value : null;
          const messageStats =
            messageStatsResult.status === "fulfilled" ? messageStatsResult.value : null;
          const gameStats =
            analyticsResult.status === "fulfilled" ? analyticsResult.value.gameStats : null;
          const viewerTrends =
            analyticsResult.status === "fulfilled" ? analyticsResult.value.viewerTrends : null;

          hasPartialFailure = [channelStatsResult, messageStatsResult, analyticsResult].some(
            (settled) => settled.status === "rejected"
          );

          // 記錄失敗的請求
          if (channelStatsResult.status === "rejected") {
            logger.warn("BFF", "取得頻道統計失敗", channelStatsResult.reason);
          }
          if (messageStatsResult.status === "rejected") {
            logger.warn("BFF", "取得訊息統計失敗", messageStatsResult.reason);
          }
          if (analyticsResult.status === "rejected") {
            logger.warn("BFF", "取得頻道分析資料失敗", analyticsResult.reason);
          }

          if (channelStatsResult.status === "rejected") {
            // 主統計失敗回 503，不可用 200+null 覆寫前端好資料
            throw new ChannelStatsUnavailableError();
          }
          // 明確標示部分失敗區塊，前端顯示提示
          // 而非區塊直接消失。null 本身亦只代表子查詢失敗（成功必回
          // 物件/陣列，[] 為無資料）；partialFailures 為 optional，
          // 舊快取缺欄位不違反合約。
          const partialFailures: string[] = [];
          if (messageStatsResult.status === "rejected") partialFailures.push("messageStats");
          if (analyticsResult.status === "rejected") {
            partialFailures.push("gameStats", "viewerTrends");
          }
          return {
            channelStats,
            messageStats,
            gameStats,
            viewerTrends,
            partialFailures,
          };
        },
        ttl,
        [`viewer:${viewerId}`, `channel:${channelId}`, CacheTags.VIEWER_BFF],
        // 任一子查詢失敗時照樣回部分結果給前端（回應形狀不變），
        // 但不寫快取，否則暫時性錯誤會被快取 TTL 長度。
        // channelStats 成功但頻道不存在時也不寫快取（下方回 404）。
        {
          shouldCache: (value) =>
            !hasPartialFailure &&
            (value as { channelStats?: { channel?: unknown } | null } | null)?.channelStats
              ?.channel !== null,
          schema: z.object({
            channelStats: viewerChannelStatsResponseSchema.nullable(),
            messageStats: viewerMessageStatsResultSchema.nullable(),
            gameStats: z.array(gameStatsSchema).nullable(),
            viewerTrends: z.array(viewerTrendPointSchema).nullable(),
            partialFailures: z.array(z.string()),
          }),
        }
      );

      // 依結果判斷（合併到同一 fill 的等待者也適用），頻道不存在回 404。
      if (result.channelStats?.channel === null) {
        return sendError(res, 404, "CHANNEL_NOT_FOUND", "Channel not found");
      }

      const duration = Date.now() - requestStart;
      if (duration > BFF_SLOW_QUERY_THRESHOLD_MS) {
        logger.warn("BFF", `BFF 查詢偏慢：頻道 ${channelId} 耗時 ${duration}ms`);
      }

      // 遮罩在 BFF 快取外套用（快取存未遮罩原始值，開關變更
      // 立即生效）；hiddenSections 放最外層，前端 normalize 不丟。
      const settings = await privacyConsentService.getCollectSettings(viewerId);
      const channelStats = result.channelStats
        ? maskChannelStats(result.channelStats, settings)
        : result.channelStats;
      const messageStats = result.messageStats
        ? maskMessageStats(result.messageStats, settings)
        : result.messageStats;
      const hiddenSections = [
        ...new Set([
          ...(channelStats?.hiddenSections ?? []),
          ...(messageStats?.hiddenSections ?? []),
        ]),
      ];
      return res.json({ ...result, channelStats, messageStats, hiddenSections });
    } catch (err) {
      if (err instanceof ChannelStatsUnavailableError) {
        return sendError(res, 503, "SERVICE_UNAVAILABLE", "Channel stats unavailable");
      }
      if (err instanceof BffTimeoutError) {
        logger.error("BFF", `BFF 查詢逾時（${this.BFF_TIMEOUT_MS}ms）：頻道 ${channelId}`);
        return sendError(res, 504, "GATEWAY_TIMEOUT", "Gateway Timeout");
      }
      logger.error("BFF", "取得頻道詳細聚合資料失敗", err);
      return sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
    }
  };
}
