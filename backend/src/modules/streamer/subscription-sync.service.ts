import { prisma } from "../../db/prisma";
import { TwitchOAuthClient } from "../auth/twitch-oauth.client";
import { streamerLogger } from "../../utils/logger";
import { hashLogId } from "../../utils/log-hash"; // 第 6 輪審查 EH：streamerId/broadcasterId 不寫明文 log
import { decryptToken } from "../../utils/crypto.utils";
import { pickActiveStreamerToken } from "../../services/twitch-token-picker";
import { lockFollowOwnerEligible } from "../../utils/viewer-eligibility";

const twitchClient = new TwitchOAuthClient();

export interface SubscriptionDataPoint {
  date: string; // ISO date string (YYYY-MM-DD)
  subsTotal: number | null;
  subsDelta: number | null;
}

export interface SubscriptionTrendResponse {
  range: string;
  data: SubscriptionDataPoint[];
  hasExactData: boolean;
  isEstimated: boolean;
  estimateSource: string;
  minDataDays: number;
  currentDataDays: number;
  availableDays: number;
}

/**
 * 同步實況主訂閱數據快照
 * 獲取當前訂閱數並儲存到 ChannelDailyStat
 * @param streamerId - 實況主 ID
 */
export async function syncSubscriptionSnapshot(streamerId: string): Promise<void> {
  try {
    // 1. 取得實況主的頻道
    const channel = await prisma.channel.findFirst({
      where: { streamerId },
      include: { streamer: true },
    });

    if (!channel) {
      throw new Error(`No channel found for streamer ID: ${streamerId}`);
    }

    // 2. 取得實況主的 Twitch access token
    // 第 3 輪審查 L5：只挑 active 的 token，取最新一筆；錯誤訊息維持
    // "No Twitch token found"（streamer.controller.ts 靠這個字串對應 401）。
    const token = await pickActiveStreamerToken({ streamerId });

    if (!token) {
      throw new Error(`No Twitch token found for streamer ID: ${streamerId}`);
    }

    // 3. 呼叫 Twitch API 獲取訂閱數
    // 第 6 輪審查 DW O2：解密失敗不再退回「原值當明文」——那會把密文當 Bearer 送去
    // Twitch，只換來 401 且看不出真正原因（金鑰錯/缺）。改拋明確的設定錯誤。
    let accessToken: string;
    try {
      accessToken = decryptToken(token.accessToken);
    } catch {
      throw new Error(
        "Twitch token decryption failed; check VIEWER_TOKEN_ENCRYPTION_KEY configuration"
      );
    }
    const { total: currentSubsTotal } = await twitchClient.getBroadcasterSubscriptions(
      channel.twitchChannelId,
      accessToken
    );

    // 4. 取得今天的日期 (YYYY-MM-DD)
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // 5. 取得昨天的 ChannelDailyStat 以計算 delta
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    const yesterdayStats = await prisma.channelDailyStat.findUnique({
      where: {
        channelId_date: {
          channelId: channel.id,
          date: yesterday,
        },
      },
    });

    // 第 6 輪審查 BM：昨天 subsTotal=0 是合法快照，不能用 truthy 判斷，
    // 否則 0 -> N 的 delta 會被寫成 null。只有沒有昨天資料（或欄位為 null）時才是 null。
    const subsDelta =
      yesterdayStats?.subsTotal != null ? currentSubsTotal - yesterdayStats.subsTotal : null;

    // 6. Upsert 今天的 ChannelDailyStat
    // 第 6 輪審查 KD：tx 內資格鎖，刪帳 commit 後晚到寫入不回寫個資
    await prisma.$transaction(async (tx) => {
      if (!(await lockFollowOwnerEligible(tx, streamerId, "streamer"))) return;
      await tx.channelDailyStat.upsert({
        where: {
          channelId_date: {
            channelId: channel.id,
            date: today,
          },
        },
        update: {
          subsTotal: currentSubsTotal,
          subsDelta,
          updatedAt: new Date(),
        },
        create: {
          channelId: channel.id,
          date: today,
          streamSeconds: 0,
          streamCount: 0,
          subsTotal: currentSubsTotal,
          subsDelta,
        },
      });
    });

    streamerLogger.info(`Subscription snapshot synced for streamer ${hashLogId(streamerId)}`, {
      subsTotal: currentSubsTotal,
      subsDelta,
      date: today.toISOString().split("T")[0],
    });
  } catch (error) {
    streamerLogger.error("Failed to sync subscription snapshot:", error);
    throw error;
  }
}

/**
 * 取得實況主訂閱趨勢資料
 * @param streamerId - 實況主 ID
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns 訂閱趨勢資料
 */
export async function getSubscriptionTrend(
  streamerId: string,
  range: string = "30d"
): Promise<SubscriptionTrendResponse> {
  // 1. 解析時間範圍
  const now = new Date();
  let days = 30;
  if (range === "7d") days = 7;
  if (range === "90d") days = 90;

  // 第 6 輪審查 GJ：N 天含今天共 N 個日曆日，與 time-series 口徑一致
  const cutoffDate = new Date(now);
  cutoffDate.setUTCHours(0, 0, 0, 0);
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - (days - 1));

  // 2. 取得實況主的頻道 ID
  const channel = await prisma.channel.findFirst({
    where: { streamerId },
  });

  if (!channel) {
    return {
      range,
      data: [],
      hasExactData: false,
      isEstimated: true,
      estimateSource: "daily_snapshot",
      minDataDays: 7,
      currentDataDays: 0,
      availableDays: 0,
    };
  }

  // 第 6 輪審查 BU：cron（jobs/sync-subscriptions.job.ts -> revenueService）只寫
  // subscription_snapshots，從不寫 channel_daily_stats.subsTotal，以前趨勢圖讀後者
  // 所以永遠是空的。改讀 subscription_snapshots：totalSubscribers -> subsTotal，
  // subsDelta 用 LAG 取前一筆快照，只有前一筆剛好是前一天才算（沿用「相較前一日」
  // 語意，缺日回 null）；LAG 在內層對 cutoff 前一天起算，視窗第一天也能有 delta。
  // 日期一律以 UTC 取 YYYY-MM-DD（與 revenue 訂閱統計一致）。回傳欄位形狀不變。
  const lagStart = new Date(cutoffDate.getTime() - 24 * 60 * 60 * 1000);
  const snapshotRows = await prisma.$queryRaw<
    Array<{ snapshotDate: Date; subsTotal: number; subsDelta: number | null }>
  >`
    SELECT "snapshotDate", "subsTotal", "subsDelta"
    FROM (
      SELECT
        "snapshotDate",
        "totalSubscribers" AS "subsTotal",
        CASE
          WHEN LAG("snapshotDate") OVER w = "snapshotDate" - INTERVAL '1 day'
            THEN "totalSubscribers" - LAG("totalSubscribers") OVER w
          ELSE NULL
        END AS "subsDelta"
      FROM subscription_snapshots
      WHERE "streamerId" = ${streamerId}
        AND "snapshotDate" >= ${lagStart.toISOString()}
      WINDOW w AS (ORDER BY "snapshotDate" ASC)
    ) t
    WHERE "snapshotDate" >= ${cutoffDate.toISOString()}
    ORDER BY "snapshotDate" ASC
  `;

  let dataPoints: SubscriptionDataPoint[] = snapshotRows.map((row) => ({
    date: new Date(row.snapshotDate).toISOString().split("T")[0],
    subsTotal: Number(row.subsTotal),
    subsDelta: row.subsDelta == null ? null : Number(row.subsDelta),
  }));

  // 第 6 輪審查 BU：舊的手動同步路徑（POST /me/sync-subscriptions）仍寫
  // channel_daily_stats；沒有任何 snapshot 時退回讀舊表，不破壞既有資料。
  if (dataPoints.length === 0) {
    const stats = await prisma.channelDailyStat.findMany({
      where: {
        channelId: channel.id,
        date: {
          gte: cutoffDate,
        },
        subsTotal: {
          not: null, // 只取有訂閱資料的記錄
        },
      },
      select: {
        date: true,
        subsTotal: true,
        subsDelta: true,
      },
      orderBy: {
        date: "asc",
      },
    });

    dataPoints = stats.map((stat) => ({
      date: stat.date.toISOString().split("T")[0], // YYYY-MM-DD
      subsTotal: stat.subsTotal,
      subsDelta: stat.subsDelta,
    }));
  }

  // 5. 計算實際可用天數
  const availableDays = dataPoints.length;

  return {
    range,
    data: dataPoints,
    hasExactData: false, // 永遠是 false，因為是每日快照
    isEstimated: true, // 永遠是 true
    estimateSource: "daily_snapshot",
    minDataDays: 7, // 建議至少 7 天資料
    currentDataDays: availableDays,
    availableDays,
  };
}
