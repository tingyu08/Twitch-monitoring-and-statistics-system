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
 * - 結束時同交易把關台前留言者的 watch-time 重算排進 DB 待辦表
 *   （enqueueWatchTimeRecalcForSessionEnd），呼叫端 commit 後喚醒
 *   記憶體佇列補撈；誤結束後重開場次也要在清 endedAt 前補排。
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

import { Prisma, type StreamSession } from "@prisma/client";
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

// 關台前留言多算修正的回望窗口（分鐘）。watch-time 推算把末則留言
// 往後延伸 POST_MESSAGE_BUFFER_MIN（watch-time.service.ts）再截到
// endedAt，但重算約留言後 60 秒就跑、場次未結束時截不到，之後無新
// 留言便永久多算最多約 10 分鐘。本常數不得小於該延伸分鐘數；不
// import watch-time.service，避免低階結束路徑反向依賴推算模組。
const SESSION_END_RECALC_WINDOW_MIN = 10;
// 新待辦 createdAt 回撥分鐘數：記憶體佇列補撈只撈建立超過 60 秒的
// 待辦（watch-time-recalc-queue refill 年齡門檻），回撥讓呼叫端
// commit 後喚醒的補撈立刻撈得到，不必等下一則留言觸發 flush。
const SESSION_END_RECALC_CREATED_AT_BACKDATE_MIN = 2;

/**
 * 把「在 endedAt 前窗口內留言過」的觀眾排進 watch-time 重算 DB
 * 待辦表。必須在寫入 endedAt 的同一交易內、且為最後一句呼叫；
 * 重開誤結束場次時在清 endedAt 前呼叫（此時 endedAt 仍是假結束
 * 時間，窗口照它算，重算在重開 commit 後讀到未結束場次、延伸
 * 不再被假結束截斷）。
 *
 * - 只設下界、不設上界：endedAt 被上限拉回過去 lastMetric 時，
 *   之後才留言者同樣以「場次未結束」算過、甚至多算更多，也要
 *   入列；查詢當下不存在的未來留言自然不在範圍。恰在
 *   endedAt-窗口的留言延伸恰到 endedAt、無多算，嚴格大於排除。
 * - DISTINCT 全窗口留言而非嚴格末則：窗口內留言後又發言者多排
 *   一次無害，換取單句集合運算；date 取留言 UTC 日（daily 以
 *   UTC 日切分，跨午夜各自入列）。不篩暫停/同意資格，重算自查
 *   並刪待辦。不加 startedAt 下限：開播前留言歸屬此場時也涵蓋。
 * - ON CONFLICT DO UPDATE 而非 DO NOTHING：本交易不持重算/flush
 *   的 per-viewer advisory lock。撞到既有待辦時 DO NOTHING 不鎖
 *   列，重算可能在本交易 commit 前 DELETE 該列並以 endedAt=null
 *   讀場次寫入多算，commit 後待辦表已空、永久漏修；DO UPDATE
 *   鎖住既有列，重算 DELETE 等本交易 commit，其後讀場次必見
 *   endedAt。createdAt 保留原值，不破壞既有延後（transient/
 *   無場次 defer 的未來 createdAt）語意。
 * - ORDER BY 與訊息 flush 的待辦 INSERT 同序（viewer, channel,
 *   date），避免多列鎖序相反死鎖；bulk 多場次靠 DISTINCT 去重，
 *   否則 DO UPDATE 同列兩次會報 21000。
 */
export async function enqueueWatchTimeRecalcForSessionEnd(
  tx: Prisma.TransactionClient,
  sessionIds: string[]
): Promise<void> {
  if (sessionIds.length === 0) {
    return;
  }
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date, "createdAt")
    SELECT DISTINCT m."viewerId", m."channelId", m."timestamp"::date,
           NOW() - ${SESSION_END_RECALC_CREATED_AT_BACKDATE_MIN}::integer * interval '1 minute'
    FROM stream_sessions s
    JOIN viewer_channel_messages m
      ON m."channelId" = s."channelId"
     AND m."timestamp" > s."endedAt" - ${SESSION_END_RECALC_WINDOW_MIN}::integer * interval '1 minute'
    WHERE s.id IN (${Prisma.join(sessionIds)})
      AND s."endedAt" IS NOT NULL
    ORDER BY 1, 2, 3
    ON CONFLICT ("viewerId", "channelId", date)
    DO UPDATE SET "createdAt" = watch_time_recalc_queue."createdAt"
  `);
}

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
  const resetChannelId = input.resetChannelLive ? session.channelId : undefined;
  // 場次結束、channel 重設、重算待辦入列同一交易：待辦與 endedAt
  // 原子 commit，崩潰不遺失修正；enqueue 放最後一句，縮小「留言
  // 在 SELECT 快照後才 commit、其重算又搶在 commit 前讀場次」的
  // 殘餘窗口。count=0（已被其他路徑結束）不重排待辦——先結束者
  // 已依其 endedAt 入列；但 channel 重設仍要做，否則 isLive 卡
  // true。timeout 比照重算交易：待辦新列 FK 檢查可能等清除/刪帳
  // 持有的 viewers 列鎖（上限 15 秒），預設 5 秒不夠。
  const count = await prisma.$transaction(
    async (tx) => {
      const sessionResult = await tx.streamSession.updateMany({
        // 已被其他路徑結束（cleanup/job 競態）不覆寫其 endedAt/duration
        where: { id: session.id, endedAt: null },
        data: { endedAt, durationSeconds, ...finalAvgViewersData(finalAvg) },
      });
      if (resetChannelId) {
        await tx.channel.update({
          where: { id: resetChannelId },
          data: {
            isLive: false,
            currentViewerCount: 0,
            currentStreamStartedAt: null,
          },
        });
      }
      if (sessionResult.count > 0) {
        await enqueueWatchTimeRecalcForSessionEnd(tx, [session.id]);
      }
      return sessionResult.count;
    },
    { maxWait: 6000, timeout: 15000 }
  );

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
 * 本次真的被停用的頻道（剛被重新追蹤的不關）。實際關閉的場次同
 * 交易排 watch-time 重算待辦（各場以自己 cap 後的 endedAt 算
 * 窗口）；回傳關閉場次數，呼叫端 commit 後據此喚醒補撈。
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
  // RETURNING 只回本次真的關閉的列，重跑不重排待辦。
  const closed = await tx.$queryRaw<Array<Pick<StreamSession, "id">>>(Prisma.sql`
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
    RETURNING s.id
  `);
  await enqueueWatchTimeRecalcForSessionEnd(
    tx,
    closed.map((row) => row.id)
  );
  return closed.length;
}
