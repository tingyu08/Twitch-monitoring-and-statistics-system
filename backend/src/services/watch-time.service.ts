/**
 * Watch Time Service
 *
 * 根據聊天訊息推算觀看時間
 * 使用「自然分段計時」邏輯
 */

import { prisma } from "../db/prisma";
import {
  Prisma,
  type Viewer,
  type ViewerChannelDailyStat,
  type ViewerPrivacyConsent,
} from "@prisma/client";
import { z } from "zod";

import { parseRawRows } from "../db/raw-rows";
import { consentVersionThreshold } from "./privacy-consent.service";
import { logger } from "../utils/logger";
import { lockViewerWrites } from "../utils/viewer-write-lock";
import { isTransientDbError } from "../utils/db-errors";
import { readEnv } from "../config/env-schema";

// 配置常數
const PRE_MESSAGE_BUFFER_MIN = 5; // 第一則訊息前保守回推 5 分鐘
const POST_MESSAGE_BUFFER_MIN = 10; // 最後一則訊息後保守延伸 10 分鐘
const MESSAGE_DRIVEN_SOURCE = "message";
// 無場次且末則留言還很新時延後重算的間隔。剛開台的自己頻道在
// EventSub 關閉時，isLive 與 session 都可能晚幾分鐘才出現（虛擬
// 場次補償要 isLive 先到）；立刻歸 0 且之後建場次不觸發重算，
// 只在開台時留言的觀眾會永久 0 秒。延後一次讓場次有機會出現，
// 真離線時重算仍是 0、末則已超過間隔便不再延後，自行終止。
const NO_SESSION_RECALC_DEFER_MS = 15 * 60 * 1000;
// 留言時刻來自 Twitch、界線時刻來自本機時鐘，兩邊時鐘差可能讓
// 恢復後首則留言看起來早界線幾百毫秒；夾取適用範圍放寬 10 秒，
// 避免那則留言的回推起點整段漏進暫停期間（同清除標記的容差）。
const COLLECTION_BOUND_CLOCK_TOLERANCE_MS = 10_000;
const WATCH_TIME_DEBUG_LOGS = readEnv("WATCH_TIME_DEBUG_LOGS");

interface StreamSessionBounds {
  startedAt: Date;
  endedAt: Date | null;
}

interface WatchTimeAccumulator {
  currentStart: Date | null;
  lastMessage: Date | null;
  totalSeconds: number;
  // 該區段最後一則訊息所屬的 session（關閉區段時 clamp 終點用）。
  // 必須用 lastMessage 的 session，不能用目前這則的——跨場區段的終點
  // 屬於上一場，拿目前這則的 session 來 clamp 等於沒有 clamp。
  lastSession?: StreamSessionBounds | null;
}

/**
 * 找訊息所屬的 session：startedAt <= msgTime 中 startedAt 最晚的一場。
 * 當天完全沒有 session 時回傳 null，呼叫端不計推算時數：bot 自己
 * 的頻道沒開台也監聽聊天，離線留言不能記成觀看。分不出「真的
 * 沒開台」與「開過台但紀錄缺失」，但正在直播而 session 尚未建立
 * 者由 loadStreamSessions 的虛擬場次補上，剛開台連 isLive 都還
 * 沒到的窗口由延後重算補；兩者都缺時寧可少算，也不要讓每句
 * 離線留言灌 15 分鐘且對帳修不掉。
 * 訊息早於所有 session 時回傳第一場（開播前的聊天 clamp 到第一場開始，
 * 約等於 0，與單場時代的行為一致）。
 * 殘留未關閉的 session（endedAt null）與新場次重疊時，取最晚開始者。
 */
function findSessionFor(
  sessions: StreamSessionBounds[],
  msgTime: Date
): StreamSessionBounds | null {
  if (sessions.length === 0) return null;
  let found: StreamSessionBounds | null = null;
  for (const session of sessions) {
    if (session.startedAt.getTime() <= msgTime.getTime()) {
      found = session;
    } else {
      break; // sessions 已按 startedAt 排序
    }
  }
  return found ?? sessions[0] ?? null;
}

/**
 * 區段 [start, end] 與當天所有場次聯集的交集秒數。
 * 只 clamp 起訖兩端不夠：兩場之間的離線空檔若留言不間斷（間隔
 * 都在 10 分鐘內），區段會整段跨過空檔，起點還在空檔裡、終點
 * 落在下一場，clamp 兩端都碰不到，空檔被整段算成觀看。交集
 * 讓空檔不計、場內照計；無場次時交集為 0。
 * 未關閉場次（endedAt null）的有效終點取下一場開始（殘留未關
 * 的舊場被新場取代，與 findSessionFor 取最晚開始者一致），
 * 無下一場時取當天結束。場次重疊時先合併再量，不重複計。
 */
function watchSecondsWithinSessions(
  start: Date,
  end: Date,
  sessions: StreamSessionBounds[],
  dayEnd?: Date
): number {
  if (end.getTime() <= start.getTime() || sessions.length === 0) return 0;
  const clipped: Array<[number, number]> = [];
  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    if (!session) continue;
    const effectiveEnd = session.endedAt ?? sessions[i + 1]?.startedAt ?? dayEnd ?? end;
    const from = Math.max(start.getTime(), session.startedAt.getTime());
    const to = Math.min(end.getTime(), effectiveEnd.getTime());
    if (to > from) clipped.push([from, to]);
  }
  clipped.sort((a, b) => a[0] - b[0]);
  let totalMs = 0;
  let mergedFrom: number | null = null;
  let mergedTo = 0;
  for (const [from, to] of clipped) {
    if (mergedFrom === null || from > mergedTo) {
      if (mergedFrom !== null) totalMs += mergedTo - mergedFrom;
      mergedFrom = from;
      mergedTo = to;
    } else if (to > mergedTo) {
      mergedTo = to;
    }
  }
  if (mergedFrom !== null) totalMs += mergedTo - mergedFrom;
  return totalMs / 1000;
}

function accumulateWatchTime(
  accumulator: WatchTimeAccumulator,
  msgTime: Date,
  sessions: StreamSessionBounds[],
  dayStart?: Date,
  dayEnd?: Date,
  // 收集界線（同意、暫停恢復、每日重開三條各自保留）：每段取
  // 不晚於段首則時刻（加時鐘容差）的界線中最晚一條，段起點
  // 回推不得早於它，否則恢復後 1 分鐘留言就把約 4 分鐘的暫停
  // 期間補進推算。不能只取三條最晚者夾所有段：暫停前同日合法
  // 留言段的起點會被推過終點整段變 0 秒，稍早的同意界線也會
  // 被較晚的恢復界線蓋掉而漏夾。晚於段首則的界線不夾該段：
  // 該段在界線前已開始（含跨界線的連續留言），照常計入。
  collectionBounds?: readonly Date[] | null
): WatchTimeAccumulator {
  // 無場次不計時（離線聊天，見 findSessionFor 註解）。交集本身
  // 也會算出 0，這裡提早回傳讓 accumulator 不累積假區段。
  if (sessions.length === 0) return accumulator;
  const session = findSessionFor(sessions, msgTime);
  // 本段適用的收集界線：不晚於段首則時刻加容差者中最晚一條。
  const applicableBoundMs = (collectionBounds ?? []).reduce<number | null>((latest, bound) => {
    const boundMs = bound.getTime();
    if (boundMs > msgTime.getTime() + COLLECTION_BOUND_CLOCK_TOLERANCE_MS) return latest;
    return latest === null || boundMs > latest ? boundMs : latest;
  }, null);
  // 區段起點不得早於所屬 session 開始，也不得早於當天開始
  const clampStart = (time: Date): Date => {
    let clamped = time;
    if (session && clamped < session.startedAt) {
      clamped = session.startedAt;
    }
    if (dayStart && clamped < dayStart) {
      clamped = dayStart;
    }
    if (applicableBoundMs !== null && clamped.getTime() < applicableBoundMs) {
      clamped = new Date(applicableBoundMs);
    }
    return clamped;
  };
  // 區段終點不得晚於所屬 session 結束，也不得晚於當天結束
  const clampEnd = (time: Date, endSession: StreamSessionBounds | null | undefined): Date => {
    let clamped = time;
    if (endSession?.endedAt && clamped > endSession.endedAt) {
      clamped = endSession.endedAt;
    }
    if (dayEnd && clamped > dayEnd) {
      clamped = dayEnd;
    }
    return clamped;
  };

  if (!accumulator.currentStart || !accumulator.lastMessage) {
    const startTime = clampStart(new Date(msgTime.getTime() - PRE_MESSAGE_BUFFER_MIN * 60 * 1000));

    return {
      currentStart: startTime,
      lastMessage: msgTime,
      totalSeconds: accumulator.totalSeconds,
      lastSession: session,
    };
  }

  const previousSessionEnd = new Date(
    accumulator.lastMessage.getTime() + POST_MESSAGE_BUFFER_MIN * 60 * 1000
  );

  if (msgTime > previousSessionEnd) {
    // 用 lastMessage 的 session clamp 前一段的終點
    const endTime = clampEnd(previousSessionEnd, accumulator.lastSession);

    const durationSeconds = watchSecondsWithinSessions(
      accumulator.currentStart,
      endTime,
      sessions,
      dayEnd
    );

    // 訊息間隔 10~15 分鐘時，新段起點（msg-5min）會早於
    // 前一段終點，重疊部分被算兩次。新段起點取 max(clampStart, 前段終點)；
    // 前段終點已按前一場 session clamp，跨場時不會把下線空檔算進來。
    const clampedNextStart = clampStart(
      new Date(msgTime.getTime() - PRE_MESSAGE_BUFFER_MIN * 60 * 1000)
    );
    const nextStart = clampedNextStart < endTime ? endTime : clampedNextStart;

    return {
      currentStart: nextStart,
      lastMessage: msgTime,
      totalSeconds: accumulator.totalSeconds + durationSeconds,
      lastSession: session,
    };
  }

  return {
    currentStart: accumulator.currentStart,
    lastMessage: msgTime,
    totalSeconds: accumulator.totalSeconds,
    lastSession: session,
  };
}

const messageSegmentSchema = z.object({
  firstAt: z.date(),
  lastAt: z.date(),
  messageCount: z.number(),
});
type MessageSegment = z.infer<typeof messageSegmentSchema>;

/**
 * 把 DB 端分好的段（相鄰間隔 >10 分鐘切段）餵進逐則累加器。
 * 首則走 accumulateWatchTime（切段、10-15 分鐘重疊修正、session/day clamp
 * 全沿用），再把 lastMessage/lastSession 換成末則——段內訊息在逐則版只改
 * 這兩個欄位且只取決於末則，故與逐則累加等價。不可把末則也餵進
 * accumulateWatchTime：段內首末相距可達數小時，會被誤切。
 */
function accumulateSegment(
  accumulator: WatchTimeAccumulator,
  segment: MessageSegment,
  sessions: StreamSessionBounds[],
  dayStart?: Date,
  dayEnd?: Date,
  collectionBounds?: readonly Date[] | null
): WatchTimeAccumulator {
  const started = accumulateWatchTime(
    accumulator,
    segment.firstAt,
    sessions,
    dayStart,
    dayEnd,
    collectionBounds
  );
  return {
    ...started,
    lastMessage: segment.lastAt,
    lastSession: findSessionFor(sessions, segment.lastAt),
  };
}

function finalizeAccumulator(
  accumulator: WatchTimeAccumulator,
  sessions: StreamSessionBounds[],
  dayStart?: Date,
  dayEnd?: Date
): WatchTimeAccumulator {
  if (accumulator.currentStart && accumulator.lastMessage) {
    let endTime = new Date(accumulator.lastMessage.getTime() + POST_MESSAGE_BUFFER_MIN * 60 * 1000);

    // 用 lastMessage 的 session clamp 終點，再 clamp 到當天結束
    if (accumulator.lastSession?.endedAt && endTime > accumulator.lastSession.endedAt) {
      endTime = accumulator.lastSession.endedAt;
    }
    if (dayEnd && endTime > dayEnd) {
      endTime = dayEnd;
    }

    return {
      ...accumulator,
      totalSeconds:
        accumulator.totalSeconds +
        watchSecondsWithinSessions(accumulator.currentStart, endTime, sessions, dayEnd),
    };
  }

  return accumulator;
}

/**
 * 以下三個 helper 由 updateViewerWatchTime 的
 * tx 箭頭函式逐字搬出（SQL、參數順序、await 順序不變），鎖與資格、
 * 待辦 DELETE、提早 return 仍留在原處。呼叫順序由測試順序護欄鎖住。
 */
async function loadStreamSessions(params: {
  tx: Prisma.TransactionClient;
  channelId: string;
  dayStart: Date;
  dayEnd: Date;
}): Promise<StreamSessionBounds[]> {
  const { tx, channelId, dayStart, dayEnd } = params;
  // 取當天所有重疊的直播 session（不只第一場）。
  // 跨午夜的場（前一天開始、今天結束）與仍在進行的場（endedAt null）
  // 都要算進來；同一天第二場的訊息不再被第一場的 endedAt 壓到 0。
  const streamSessions = await tx.streamSession.findMany({
    where: {
      channelId,
      startedAt: {
        lt: dayEnd,
      },
      OR: [{ endedAt: null }, { endedAt: { gte: dayStart } }],
    },
    select: {
      startedAt: true,
      endedAt: true,
    },
    orderBy: {
      startedAt: "asc",
    },
  });

  // 新場 session 由 stream-status 每 5 分鐘建立，
  // 但 channel.isLive/currentStreamStartedAt 由 EventSub 即時或
  // update-live-status 每分鐘先更新。session 尚未建立時留言會被
  // findSessionFor 歸到同日上一場、終點截到上一場 endedAt 算成
  // 0 秒，且重算只由新留言觸發、可能永不修正。尚無對應 session
  //（startedAt >= 開台時間者）時補虛擬場次（endedAt null）再算。
  const channel = await tx.channel.findUnique({
    where: { id: channelId },
    select: { isLive: true, currentStreamStartedAt: true },
  });
  const liveStartedAt = channel?.isLive ? channel.currentStreamStartedAt : null;
  if (
    liveStartedAt &&
    liveStartedAt.getTime() < dayEnd.getTime() &&
    !streamSessions.some((s) => s.startedAt.getTime() >= liveStartedAt.getTime())
  ) {
    streamSessions.push({ startedAt: liveStartedAt, endedAt: null });
    streamSessions.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  }
  return streamSessions;
}

async function loadMessageSegments(params: {
  tx: Prisma.TransactionClient;
  viewerId: string;
  channelId: string;
  dayStart: Date;
  dayEnd: Date;
  // 每日開關關→開界線：界線前的訊息不進重算。每日關閉不擋留言
  // 入庫（入庫看的是留言收集開關），關閉期間訊息確實在庫裡，
  // 靠這裡的查詢下界排除。同意/暫停界線不作查詢下界：界線前
  // 同日合法訊息須保留計入，只由逐段夾回推起點擋補寫。
  dailyResumedAt?: Date | null;
}): Promise<MessageSegment[]> {
  const { tx, viewerId, channelId, dayStart, dayEnd, dailyResumedAt } = params;
  // 分段在 DB 端用 window function 算（gaps-and-islands），
  // 只回每段首末則與則數。以前 findMany 拉當天全部留言 timestamp 回 JS
  // 逐則累加，沒裝 extension 的活躍觀眾每 60 秒重讀整天留言（一天累計
  // O(n^2) 筆傳輸與物件配置）；段間隔 >10 分鐘，一天最多 144 段。
  // DB 端仍掃 (viewerId, channelId, timestamp) 索引範圍，未消除該掃描。
  // 等價性：切段條件只看相鄰 timestamp 間隔（不受 clamp 影響），段內
  // 訊息只更新 lastMessage/lastSession（只取決於末則），currentStart
  // 不變；所以每段餵首則進 accumulateWatchTime（切段/重疊修正/clamp
  // 全沿用原邏輯）再把 lastMessage/lastSession 換成末則，與逐則累加
  // 數學等價。不可把首末兩則都餵進去：段內間隔各 <10 分鐘但首末相距
  // 可達數小時，會被誤切成兩段。
  // timestamp 是不帶時區的 timestamp，用 UTC 字串 ::timestamp 解析，
  // 不依賴 session TimeZone（比照 aggregate-daily-messages.job）。
  // ORDER BY 只用 timestamp（同 timestamp 間隔 0、不切段，首末值與
  // session 相同）；id 不在複合索引裡，加了多一次排序與回表。SUM()
  // OVER 用預設 RANGE frame：同 timestamp 的 peer 列拿到相同 grp。
  // COUNT(*) 必須 ::integer，否則 pg 回 BigInt、與 number 相加丟錯。
  // 下界取 dayStart 與每日界線較晚者；界線帶毫秒而字串只到秒，
  // 向上進位到整秒，避免截斷後把界線前同秒的訊息放進來。
  const lowerBoundMs = Math.max(
    dayStart.getTime(),
    dailyResumedAt ? Math.ceil(dailyResumedAt.getTime() / 1000) * 1000 : Number.NEGATIVE_INFINITY
  );
  const dayStartStr = new Date(lowerBoundMs).toISOString().slice(0, 19).replace("T", " ");
  const dayEndStr = dayEnd.toISOString().slice(0, 19).replace("T", " ");
  return parseRawRows(
    "watch-time-message-segments",
    messageSegmentSchema,
    await tx.$queryRaw(Prisma.sql`
    WITH ordered AS (
      SELECT "timestamp" AS ts,
             LAG("timestamp") OVER (ORDER BY "timestamp") AS prev_ts
      FROM viewer_channel_messages
      WHERE "viewerId" = ${viewerId}::text
        AND "channelId" = ${channelId}::text
        AND "timestamp" >= ${dayStartStr}::timestamp
        AND "timestamp" < ${dayEndStr}::timestamp
    ), grouped AS (
      SELECT ts,
             SUM(CASE
               WHEN prev_ts IS NULL
                 OR ts - prev_ts > ${POST_MESSAGE_BUFFER_MIN}::integer * interval '1 minute'
               THEN 1 ELSE 0 END
             ) OVER (ORDER BY ts) AS grp
      FROM ordered
    )
    SELECT MIN(ts) AS "firstAt", MAX(ts) AS "lastAt",
           COUNT(*)::integer AS "messageCount"
    FROM grouped
    GROUP BY grp
    ORDER BY grp
  `)
  );
}

async function upsertDailyAndSyncTotals(params: {
  tx: Prisma.TransactionClient;
  viewerId: string;
  channelId: string;
  dayStart: Date;
  totalWatchSeconds: number;
  totalMessages: number;
  prevWatchSeconds: number | null;
  dailyResumedAt?: Date | null;
}): Promise<void> {
  const {
    tx,
    viewerId,
    channelId,
    dayStart,
    totalWatchSeconds,
    totalMessages,
    prevWatchSeconds,
    dailyResumedAt,
  } = params;
  const dayEndMs = dayStart.getTime() + 24 * 60 * 60 * 1000;
  // 聊天推算只更新 estimated 欄，measured 保留不動，有效值取
  // 較大：實測日照樣重算推算（推算追過實測時有效值跟著升），
  // 推算下修也不會把有效值壓到實測以下。寫入前先正規化既有
  // 列：拆欄 migration 與換版（或回滾）之間舊碼只寫
  // watchSeconds，watchSeconds 大於兩欄較大者代表兩欄過期，
  // 依 source 把 watchSeconds 併回對應欄。source 改導出標示：
  // 有實測標 extension，否則 message。
  // 清除標記當天推算只升不降（清訊息保留推算時數的定案）；
  // 其餘允許重算修正偏高推算。
  const totalWatchSecondsRounded = Math.round(totalWatchSeconds);
  const clearMarkerRow = await tx.viewerMessageClearMarker.findFirst({
    where: {
      viewerId,
      clearedAt: { gte: dayStart },
      OR: [{ channelId }, { channelId: null }],
    },
    select: { id: true },
  });
  // 每日界線落在當日時，界線前合法推算（關閉前算好的）不得被
  // 界線後重算抹掉下修：與清除標記同走 GREATEST 只升不降。
  // 舊值只含關閉前推算（關閉期間重算不合格），不會把洞補回來。
  const clearMarker =
    clearMarkerRow !== null ||
    (dailyResumedAt !== null &&
      dailyResumedAt !== undefined &&
      dailyResumedAt.getTime() > dayStart.getTime() &&
      dailyResumedAt.getTime() < dayEndMs);
  const normalizedMeasured = Prisma.sql`CASE
    WHEN viewer_channel_daily_stats.source = 'extension'
      AND viewer_channel_daily_stats."watchSeconds" > GREATEST(
        viewer_channel_daily_stats."measuredWatchSeconds",
        viewer_channel_daily_stats."estimatedWatchSeconds"
      )
      THEN GREATEST(
        viewer_channel_daily_stats."measuredWatchSeconds",
        viewer_channel_daily_stats."watchSeconds"
      )
    ELSE viewer_channel_daily_stats."measuredWatchSeconds"
  END`;
  const normalizedEstimated = Prisma.sql`CASE
    WHEN viewer_channel_daily_stats.source <> 'extension'
      AND viewer_channel_daily_stats."watchSeconds" > GREATEST(
        viewer_channel_daily_stats."measuredWatchSeconds",
        viewer_channel_daily_stats."estimatedWatchSeconds"
      )
      THEN viewer_channel_daily_stats."watchSeconds"
    ELSE viewer_channel_daily_stats."estimatedWatchSeconds"
  END`;
  const newEstimated = clearMarker
    ? Prisma.sql`GREATEST(${normalizedEstimated}, excluded."estimatedWatchSeconds")`
    : Prisma.sql`excluded."estimatedWatchSeconds"`;
  const upserted = await tx.$queryRaw<
    Array<Pick<ViewerChannelDailyStat, "watchSeconds">>
  >(Prisma.sql`
    INSERT INTO viewer_channel_daily_stats
      (id, "viewerId", "channelId", date, "watchSeconds", "estimatedWatchSeconds",
       "messageCount", "emoteCount", source, "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, ${viewerId}::text, ${channelId}::text, ${dayStart}::date, ${totalWatchSecondsRounded}::integer, ${totalWatchSecondsRounded}::integer, ${totalMessages}::integer, 0, ${MESSAGE_DRIVEN_SOURCE}::text, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT("viewerId", "channelId", date) DO UPDATE SET
      "measuredWatchSeconds" = ${normalizedMeasured},
      "estimatedWatchSeconds" = ${newEstimated},
      "watchSeconds" = GREATEST(${normalizedMeasured}, ${newEstimated}),
      source = CASE
        WHEN (${normalizedMeasured}) > 0 THEN 'extension'
        ELSE excluded.source
      END,
      "updatedAt" = CURRENT_TIMESTAMP
    RETURNING "watchSeconds"
  `);
  const newWatchSeconds = upserted[0]?.watchSeconds ?? totalWatchSecondsRounded;
  // 訊息路徑同步 lifetime 與摘要（以有效值變化判斷）：
  // - 下修：無清除標記且新有效值較低時，以 daily 總和精確
  //   覆寫，lifetime/summary 跟著降（歷史偏高部分一併修正，
  //   是「下降只走受控全量重算」的既有例外）。
  // - 其餘：無條件只升不降同步，避免足跡/徽章（只讀 lifetime）
  //   與列表（取較大）差約一天；無變化時 col < minutes 不寫入，
  //   列不存在時 UPDATE 0 列不建列（建列是 flush/follow-sync 的事）。
  const isDownwardRevision =
    !clearMarker && prevWatchSeconds !== null && newWatchSeconds < prevWatchSeconds;
  for (const table of ["viewer_channel_lifetime_stats", "viewer_channel_summary"]) {
    const isLifetime = table.endsWith("lifetime_stats");
    const col = isLifetime ? "totalWatchTimeMinutes" : "totalWatchMin";
    if (isDownwardRevision) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE ${Prisma.raw(table)} SET ${Prisma.raw(`"${col}"`)} = COALESCE((
          SELECT FLOOR(SUM("watchSeconds") / 60)::integer FROM viewer_channel_daily_stats
          WHERE "viewerId" = ${viewerId}::text AND "channelId" = ${channelId}::text
        ), 0)
        WHERE "viewerId" = ${viewerId}::text AND "channelId" = ${channelId}::text
      `);
    } else {
      // lifetime 一併更新 updatedAt（同心跳路徑），summary 不動。
      const touchUpdatedAt = isLifetime
        ? Prisma.sql`, "updatedAt" = CURRENT_TIMESTAMP`
        : Prisma.empty;
      await tx.$executeRaw(Prisma.sql`
        UPDATE ${Prisma.raw(table)} t
        SET ${Prisma.raw(`"${col}"`)} = e.minutes${touchUpdatedAt}
        FROM (
          SELECT FLOOR(SUM("watchSeconds") / 60)::integer AS minutes
          FROM viewer_channel_daily_stats
          WHERE "viewerId" = ${viewerId}::text AND "channelId" = ${channelId}::text
        ) e
        WHERE t."viewerId" = ${viewerId}::text
          AND t."channelId" = ${channelId}::text
          AND t.${Prisma.raw(`"${col}"`)} < e.minutes
      `);
    }
  }
}

type WatchTimeEligibilityRow = Pick<Viewer, "id" | "consentedAt" | "collectionResumedAt"> &
  Pick<ViewerPrivacyConsent, "dailyWatchTimeResumedAt">;

/** 資格列 → 每日界線與三條收集界線清單（null/undefined 不設界線）。 */
function resolveCollectionBounds(row: WatchTimeEligibilityRow): {
  dailyResumedAt: Date | null;
  collectionBounds: Date[];
} {
  const dailyResumedAt =
    row.dailyWatchTimeResumedAt instanceof Date ? row.dailyWatchTimeResumedAt : null;
  const collectionBounds = [row.consentedAt, row.collectionResumedAt, dailyResumedAt].filter(
    (value): value is Date => value instanceof Date
  );
  return { dailyResumedAt, collectionBounds };
}

/**
 * 更新使用者在特定頻道特定日期的觀看時間
 *
 * 目前觀看時數採用留言驅動的重算模式：
 * - 每批留言成功入庫後，會依 viewer/channel/date 重新計算當天觀看秒數
 * - `allowOverwrite: true` 用於允許這條留言驅動流程覆寫當日資料
 * - `allowOverwrite: false` 時直接略過，避免非預期的背景流程寫入
 *
 * @param viewerId - 觀眾 ID
 * @param channelId - 頻道 ID
 * @param date - 日期（會被正規化到當天 00:00:00）
 * @param options.allowOverwrite - 是否允許覆蓋現有資料（預設 false）
 *   - `false` (預設): 跳過重算
 *   - `true`: 從訊息重新計算並覆蓋當日資料
 * @returns 成功（含合法略過：不允許覆寫 / 當天無訊息 / viewer 不符資格）
 *   回 true；非暫時性 DB 錯誤回 false，暫時性錯誤往上拋（呼叫端
 *   不消耗次數上限）。以前錯誤在這裡被吞掉回 void，呼叫端的 failed 計數永遠是 0。
 */
export async function updateViewerWatchTime(
  viewerId: string,
  channelId: string,
  date: Date,
  options?: { allowOverwrite?: boolean }
): Promise<boolean> {
  try {
    if (!options?.allowOverwrite) {
      logger.debug(
        "WatchTime",
        `Skip overwrite recalculation for viewer ${viewerId} channel ${channelId} (single writer mode)`
      );
      return true;
    }

    // 正規化日期到當天開始
    const dayStart = new Date(date);
    dayStart.setUTCHours(0, 0, 0, 0);

    const dayEnd = new Date(dayStart);
    dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);

    // 讀取與計算搬進 tx、資格 FOR SHARE 之後。
    // 鎖外先讀會讀到清除訊息前的舊訊息，清除 commit 後把舊 messageCount
    // 與推算秒數寫回 daily 列。
    let totalWatchSeconds = 0;
    await prisma.$transaction(
      async (tx) => {
        await lockViewerWrites(tx, [viewerId]);
        // 界線欄位一併取回（每日界線用純量子查詢，理由同心跳 flush：
        // LEFT JOIN 會讓 FOR SHARE 撞外連接可空側）。每日界線作段
        // 查詢下界排除關閉期間訊息；三條界線逐段夾回推起點。
        const eligible = await tx.$queryRaw<
          Array<
            Pick<Viewer, "id" | "consentedAt" | "collectionResumedAt"> &
              Pick<ViewerPrivacyConsent, "dailyWatchTimeResumedAt">
          >
        >(Prisma.sql`
        SELECT id, "consentedAt", "collectionResumedAt",
          (SELECT c."dailyWatchTimeResumedAt" FROM viewer_privacy_consents c
           WHERE c."viewerId" = viewers.id) AS "dailyWatchTimeResumedAt"
        FROM viewers
        WHERE id = ${viewerId}::text
          AND "collectionPaused" = false
          AND "isAnonymized" = false
          AND "consentedAt" IS NOT NULL AND COALESCE("consentVersion", 1) >= ${consentVersionThreshold()}
          AND NOT EXISTS (
            SELECT 1 FROM viewer_privacy_consents c
            WHERE c."viewerId" = viewers.id AND c."collectDailyWatchTime" = false
          )
        FOR SHARE
      `);
        // 重算待辦在同 tx 刪除。位置關鍵：
        // 必須在 FOR SHARE 之後（刪帳 tx 先 UPDATE viewers 再刪待辦，
        // 放前面會互等死鎖），且在所有提早 return 之前（不合資格、
        // 無訊息都不會再重算，留著會被補撈無限重排）。
        // flush 與重算同持 per-viewer advisory lock 序列化：重算取得
        // 鎖之前 commit 的訊息一定被本次讀到，之後的 flush 會再 INSERT
        // 新待辦，所以不需要 generation guard；tx rollback 時待辦保留。
        // date 以 UTC 字串 ::date 傳入，不依賴 session TimeZone。
        await tx.$executeRaw(Prisma.sql`
        DELETE FROM watch_time_recalc_queue
        WHERE "viewerId" = ${viewerId}::text
          AND "channelId" = ${channelId}::text
          AND date = ${dayStart.toISOString().slice(0, 10)}::date
      `);
        const eligibleRow = eligible[0];
        if (!eligibleRow) return;
        const { dailyResumedAt, collectionBounds } = resolveCollectionBounds(eligibleRow);

        // 實測日也照樣重算推算（推算欄與實測欄分開存、有效值取
        // 較大），代價是裝了 extension 的觀眾發言後恢復每 60 秒
        // debounce 重算一次。prevDaily 讀舊有效值供下修同步判斷；
        // 本 tx 已持 lockViewerWrites，心跳 flush 共用同一把鎖。
        const prevDaily = await tx.viewerChannelDailyStat.findFirst({
          where: { viewerId, channelId, date: dayStart },
          select: {
            watchSeconds: true,
            measuredWatchSeconds: true,
            estimatedWatchSeconds: true,
          },
        });
        const prevWatchSeconds = prevDaily
          ? Math.max(
              prevDaily.watchSeconds,
              prevDaily.measuredWatchSeconds,
              prevDaily.estimatedWatchSeconds
            )
          : null;

        const streamSessions = await loadStreamSessions({
          tx,
          channelId,
          dayStart,
          dayEnd,
        });

        let accumulator: WatchTimeAccumulator = {
          currentStart: null,
          lastMessage: null,
          totalSeconds: 0,
        };
        let totalMessages = 0;

        const segments = await loadMessageSegments({
          tx,
          viewerId,
          channelId,
          dayStart,
          dayEnd,
          dailyResumedAt,
        });

        for (const segment of segments) {
          totalMessages += segment.messageCount;
          accumulator = accumulateSegment(
            accumulator,
            segment,
            streamSessions,
            dayStart,
            dayEnd,
            collectionBounds
          );
        }

        if (totalMessages === 0) {
          return;
        }

        accumulator = finalizeAccumulator(accumulator, streamSessions, dayStart, dayEnd);

        totalWatchSeconds = accumulator.totalSeconds;

        await upsertDailyAndSyncTotals({
          tx,
          viewerId,
          channelId,
          dayStart,
          totalWatchSeconds,
          totalMessages,
          prevWatchSeconds,
          dailyResumedAt,
        });

        // 無場次但末則留言還很新：可能是剛開台、isLive 與
        // session 都還沒到（見 NO_SESSION_RECALC_DEFER_MS）。
        // 同 tx 把待辦以未來 createdAt 寫回，補撈到期再算一次；
        // 真離線時那次仍是 0 且末則已超過間隔，不再延後。
        // 待辦表穩態靠補撈喚醒：期間有其他留言的 flush 輪次
        // 或重啟才會撈到，閒置時可能晚於間隔才重算。
        const lastMessageAt = segments[segments.length - 1]?.lastAt;
        if (
          streamSessions.length === 0 &&
          lastMessageAt &&
          Date.now() - lastMessageAt.getTime() < NO_SESSION_RECALC_DEFER_MS
        ) {
          await tx.$executeRaw(Prisma.sql`
            INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date, "createdAt")
            VALUES (${viewerId}::text, ${channelId}::text, ${dayStart
              .toISOString()
              .slice(0, 10)}::date, ${new Date(
              Date.now() + NO_SESSION_RECALC_DEFER_MS
            )}::timestamptz)
            ON CONFLICT DO NOTHING
          `);
        }
      },
      { maxWait: 6000, timeout: 15000 }
    );

    if (WATCH_TIME_DEBUG_LOGS) {
      logger.debug(
        "WatchTime",
        `已更新觀看時數：viewer=${viewerId}，channel=${channelId}，${Math.round(totalWatchSeconds / 60)} 分鐘`
      );
    }
    return true;
  } catch (error) {
    // 暫時性 DB 錯誤往上拋，讓呼叫端不消耗重算次數上限；
    // DB 中斷超過約 3-4 分鐘原本會把 target 丟棄、watchSeconds 永久偏低。
    if (isTransientDbError(error)) throw error;
    logger.error("WatchTime", "更新觀看時數失敗", error);
    return false;
  }
}

export const __watchTimeTestables = {
  accumulateWatchTime,
  accumulateSegment,
  finalizeAccumulator,
};
