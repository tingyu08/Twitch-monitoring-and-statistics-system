/**
 * Stream Session 結束的唯一實作。
 *
 * 結束場次原本有三份語意不同的實作：stream-status job（有 lastMetric
 * 上限）、Twurple EventSub offline（無上限、endedAt 可早於 startedAt）、
 * sync-user-follows cleanup bulk SQL（無上限，停用頻道時中斷過的場次
 * 時長被灌大）。本檔集中語意：
 * - endedAt 不早於 startedAt（duration 不為負）。
 * - 長時間中斷後以最後一筆 metric 為結束（上限），不灌大時長；
 *   門檻 max(30, 3×採樣分鐘)。
 * - 結束時以 stream_metrics 真平均覆寫 avgViewers（stream-session-avg）。
 * - 條件寫入 endedAt IS NULL，已被其他路徑結束時不覆寫，回報既有值。
 *
 * 呼叫端責任（endStreamSession）：本檔不取寫入閘門。STREAM_SESSION_*
 * 三個 key 解析成同一資源 "stream-session"，閘門不可重入；呼叫端須在
 * 外層 runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_END, ...) 內
 * 呼叫，查詢 open session 與寫入才同在一次閘門內序列化。
 *
 * 停用頻道的 bulk 版在下方 endOpenSessionsForDisabledChannels，
 * sync-user-follows cleanup 與 retention cleanup 都呼叫它：中斷過久以
 * 最後一筆 metric 結束，無 metric 則以 NOW 結束。bulk 版不走上述閘門，
 * 靠條件寫入 endedAt IS NULL 防並發覆寫已關場次。
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { computeFinalAvgViewers, finalAvgViewersData } from "./stream-session-avg";
import { readEnv } from "../config/env-schema";

// 採樣間隔與結束上限門檻共用同一常數（services 不得 import jobs，
// stream-status job 改 import 這裡）。非法值（NaN/負數）由
// env-schema 寬鬆退預設 10 並警告：舊 JS 路徑 NaN 只是永不觸發上限，
// 帶進 bulk SQL 會讓停用交易整筆失敗。0=每輪採樣合法，保留。
export const METRIC_SAMPLE_MINUTES = readEnv("STREAM_METRIC_SAMPLE_MINUTES");

/** 結束時間與最後一筆 metric 相差超過此值，視為中斷，endedAt 拉回 lastMetric。 */
export const SESSION_END_CAP_MS = Math.max(30, 3 * METRIC_SAMPLE_MINUTES) * 60 * 1000;

export interface StreamSessionEnd {
  endedAt: Date;
  durationSeconds: number;
}

/**
 * 純函式：由 requestedEndedAt 與最後一筆 metric 時間算結束時間與時長。
 * applyCap=false 時信任 requestedEndedAt（EventSub 即時 offline 且確認
 * 為目前場次時，now 是直接觀測，不因 metrics 停採而低估）；仍不早於
 * startedAt。無 metric 時無上限可套（EventSub 建的場次可能無 metric）。
 */
export function resolveStreamSessionEnd(input: {
  startedAt: Date;
  requestedEndedAt: Date;
  lastMetricAt: Date | null;
  applyCap?: boolean;
  capMs?: number;
}): StreamSessionEnd {
  const { startedAt, lastMetricAt } = input;
  let endedAt = new Date(Math.max(input.requestedEndedAt.getTime(), startedAt.getTime()));
  if (
    input.applyCap !== false &&
    lastMetricAt &&
    endedAt.getTime() - lastMetricAt.getTime() > (input.capMs ?? SESSION_END_CAP_MS)
  ) {
    endedAt = new Date(Math.max(lastMetricAt.getTime(), startedAt.getTime()));
  }
  return {
    endedAt,
    durationSeconds: Math.floor((endedAt.getTime() - startedAt.getTime()) / 1000),
  };
}

export interface EndStreamSessionResult extends StreamSessionEnd {
  /** false 代表場次已被其他路徑結束，本次未覆寫；endedAt/duration 為既有值。 */
  ended: boolean;
}

/**
 * 結束單一場次。呼叫端須已持有 STREAM_SESSION_END 寫入閘門（見檔頭）。
 * resetChannelLive 時 session 結束與 channel isLive 重設同一交易寫入，
 * channelId 取 session.channelId，避免兩個 id 不一致。
 */
export async function endStreamSession(input: {
  session: { id: string; channelId?: string; startedAt: Date };
  /** 重開台切分傳新場 startedAt；EventSub 傳事件接收時刻（重試不漂移）。 */
  endedAtOverride?: Date;
  /** true 時信任 endedAtOverride/now，不套 lastMetric 上限（見 resolve 註解）。 */
  trustRequestedEndedAt?: boolean;
  resetChannelLive?: boolean;
}): Promise<EndStreamSessionResult> {
  const { session } = input;
  if (input.resetChannelLive && !session.channelId) {
    throw new Error("endStreamSession resetChannelLive 需要 session.channelId");
  }

  const lastMetric = input.trustRequestedEndedAt
    ? null
    : await prisma.streamMetric.findFirst({
        where: { streamSessionId: session.id },
        orderBy: { timestamp: "desc" },
        select: { timestamp: true },
      });
  const { endedAt, durationSeconds } = resolveStreamSessionEnd({
    startedAt: session.startedAt,
    requestedEndedAt: input.endedAtOverride ?? new Date(),
    lastMetricAt: lastMetric?.timestamp ?? null,
    applyCap: !input.trustRequestedEndedAt,
  });

  // 直播中 avgViewers 是 EMA 近似，結束時用 metrics 真平均寫回
  const finalAvg = await computeFinalAvgViewers(session.id);
  const sessionUpdate = prisma.streamSession.updateMany({
    // 已被其他路徑結束（cleanup/job 競態）不覆寫其 endedAt/duration
    where: { id: session.id, endedAt: null },
    data: { endedAt, durationSeconds, ...finalAvgViewersData(finalAvg) },
  });
  let count: number;
  const resetChannelId = input.resetChannelLive ? session.channelId : undefined;
  if (resetChannelId) {
    const [sessionResult] = await prisma.$transaction([
      sessionUpdate,
      prisma.channel.update({
        where: { id: resetChannelId },
        data: {
          isLive: false,
          currentViewerCount: 0,
          currentStreamStartedAt: null,
        },
      }),
    ]);
    count = sessionResult.count;
  } else {
    count = (await sessionUpdate).count;
  }

  if (count === 0) {
    // 重試時前次可能其實已 commit，或其他路徑先結束：回報 DB 既有值，
    // 呼叫端仍應照常清快取/推播，不可當成「沒變更」。
    const existing = await prisma.streamSession.findUnique({
      where: { id: session.id },
      select: { endedAt: true, durationSeconds: true },
    });
    return {
      ended: false,
      endedAt: existing?.endedAt ?? endedAt,
      durationSeconds: existing?.durationSeconds ?? durationSeconds,
    };
  }
  return { ended: true, endedAt, durationSeconds };
}

/**
 * bulk 版：關閉已停用頻道仍開著的場次（sync-user-follows cleanup 與
 * retention cleanup 用）。語意同 resolveStreamSessionEnd 上限版：
 * 中斷超過門檻以最後一筆 metric 結束，無 metric 則以 NOW 結束（無上限
 * 可套），avgViewers 以 metrics 真平均覆寫、無 metrics 保留原值。
 * 必須在停用頻道的同一交易內呼叫；isMonitored=false 篩選確保只關
 * 本次真的被停用的頻道（剛被重新追蹤的不關）。
 */
export async function endOpenSessionsForDisabledChannels(
  tx: Prisma.TransactionClient,
  channelIds: string[]
): Promise<number> {
  if (channelIds.length === 0) {
    return 0;
  }
  // SET 內的 duration 讀不到同句剛寫的 endedAt，故在子查詢先算一次
  // ended_at 再共用；目標列再加 endedAt IS NULL 防並發覆寫已關場次。
  // NOW() 截到毫秒與 JS Date 精度一致，duration 不差 1 秒。
  return tx.$executeRaw(Prisma.sql`
    UPDATE stream_sessions s
    SET "endedAt" = e.ended_at,
        "durationSeconds" = FLOOR(EXTRACT(EPOCH FROM e.ended_at - s."startedAt"))::integer,
        "avgViewers" = COALESCE(e.avg_viewers, s."avgViewers"),
        "updatedAt" = NOW()
    FROM (
      SELECT ss.id,
             m.avg_viewers,
             GREATEST(
               ss."startedAt",
               CASE
                 WHEN n.t - m.last_at > ${SESSION_END_CAP_MS}::float8 * interval '1 millisecond'
                 THEN m.last_at
                 ELSE n.t
               END
             ) AS ended_at
      FROM stream_sessions ss
      CROSS JOIN (SELECT date_trunc('milliseconds', NOW() AT TIME ZONE 'UTC') AS t) n
      LEFT JOIN LATERAL (
        SELECT MAX("timestamp") AS last_at,
               ROUND(AVG("viewerCount"))::integer AS avg_viewers
        FROM stream_metrics
        WHERE "streamSessionId" = ss.id
      ) m ON TRUE
      WHERE ss."endedAt" IS NULL
        AND ss."channelId" IN (
          SELECT id FROM channels
          WHERE id IN (${Prisma.join(channelIds)})
            AND "isMonitored" = false
        )
    ) e
    WHERE s.id = e.id
      AND s."endedAt" IS NULL
  `);
}
