/**
 * 拆分：stream-status session 建立/更新/結束與快取失效。
 * write guard 持有方式、prisma 主池路由皆與拆分前相同；
 * endStreamSessionJob 為原 private endStreamSession，避免與
 * stream-session.service 的 endStreamSession 同名混淆。
 */

import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import { runWithWriteGuard } from "../utils/job-write-guard";
import {
  endStreamSession,
  enqueueWatchTimeRecalcForSessionEnd,
} from "../services/stream-session.service";
import { wakePersistedWatchTimeTargets } from "../services/watch-time-recalc-wakeup";
import { WriteGuardKeys } from "../constants";
import { cacheManager } from "../utils/cache-manager";
import { SAME_STREAM_STARTED_AT_TOLERANCE_MS } from "./stream-status-config";
import type { CreateSessionOutcome } from "./stream-status.types";

/**
 * 判斷目前直播是否與進行中 session 為不同場次。
 * - startedAt 相差超過 60 秒 → 不同場
 * - 兩邊皆為 Helix 真實 id 且不同 → 不同場
 * - 任一邊為合成 id（channel:<id>:<startedAt> 或 eventsub_<id>_<ms>）
 * 只比 startedAt，避免合成 id 升級為真實 id 時誤切。
 */
export function isDifferentStream(
  activeSession: { twitchStreamId: string | null; startedAt: Date },
  stream: { id: string; startedAt: Date }
): boolean {
  const startedAtDiffMs = Math.abs(stream.startedAt.getTime() - activeSession.startedAt.getTime());
  if (startedAtDiffMs > SAME_STREAM_STARTED_AT_TOLERANCE_MS) {
    return true;
  }

  const sessionId = activeSession.twitchStreamId;
  // Helix 真實 stream id 是純數字；channel:/eventsub_
  // 都是合成 id。只認 channel: 會把 eventsub_ 誤判真實 id 而切場。
  const bothReal = !!sessionId && /^\d+$/.test(sessionId) && /^\d+$/.test(stream.id);
  return bothReal && sessionId !== stream.id;
}

/**
 * 建立新的 StreamSession（優化版：減少 DB 查詢）
 */
export async function createStreamSession(
  channel: { id: string; channelName: string; streamerId?: string | null },
  stream: {
    id: string;
    title: string;
    gameName: string;
    viewerCount: number;
    startedAt: Date;
  }
): Promise<CreateSessionOutcome> {
  let outcome: CreateSessionOutcome = "created";
  let abortedUnmonitored = false;
  await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_CREATE, async () => {
    // 建立/重開 session 前先在交易內條件寫入 channel 列
    // （isMonitored=true 才通過），擋住「讀取後被 cleanup 停用」的競態，
    // 否則會在停用頻道上留下永遠關不掉的 open session。順序比照
    // EventSub online：先寫 channel 列拿列鎖，再動 session。
    await prisma.$transaction(
      async (tx) => {
        const locked = await tx.channel.updateMany({
          where: { id: channel.id, isMonitored: true },
          data: { updatedAt: new Date() },
        });
        if (locked.count === 0) {
          abortedUnmonitored = true;
          return;
        }

        // twitchStreamId 有兩種來源——Helix 真實 id 與
        // 快照合成 id（channel:<id>:<startedAt>）。只用 twitchStreamId
        // 去重時，同一場直播換路徑回來會新建重疊 session 重複計算時數；
        // 改以 (channelId, startedAt) 為路徑無關的同一場直播鍵。
        const existing = await tx.streamSession.findFirst({
          where: {
            OR: [
              { twitchStreamId: stream.id },
              { channelId: channel.id, startedAt: stream.startedAt },
            ],
          },
          orderBy: { createdAt: "asc" },
          select: { id: true, twitchStreamId: true, peakViewers: true, endedAt: true },
        });
        // 以 startedAt 找到的既有 session 若兩邊都是真實 id
        // 且不同，是不同場直播（重開台切分後 startedAt 恰相同），不得重開舊的。
        const existingId = existing?.twitchStreamId;
        const incompatibleExisting =
          !!existingId &&
          /^\d+$/.test(existingId) &&
          /^\d+$/.test(stream.id) &&
          existingId !== stream.id;
        const reusableExisting = incompatibleExisting ? null : existing;
        // endedAt 有值才是重開；仍開著的是沿用（如 shared 模式
        // EventSub 已先建場），不可誤報重開/新場次。
        outcome = !reusableExisting
          ? "created"
          : reusableExisting.endedAt
            ? "reopened"
            : "alreadyOpen";

        const isSyntheticId = !/^\d+$/.test(stream.id); // channel:/eventsub_ 合成 id 不覆寫真實 id
        // 誤結束後重開：清 endedAt 前先依假結束時間把窗口內留言者
        // 排重算待辦。結束時排的待辦可能已重算、把延伸截在假結束
        // 時間少算；重開後無新留言者不會再觸發重算，須在此補排，
        // 重算在重開 commit 後讀到未結束場次恢復延伸（helper 註解）。
        if (reusableExisting?.endedAt) {
          await enqueueWatchTimeRecalcForSessionEnd(tx, [reusableExisting.id]);
        }

        const session = reusableExisting
          ? await tx.streamSession.update({
              where: { id: reusableExisting.id },
              data: {
                // 合成 id 建立的 session 後來拿到真實 id 時升級；反之保留真實 id。
                ...(isSyntheticId ? {} : { twitchStreamId: stream.id }),
                title: stream.title,
                category: stream.gameName,
                // 重開不得把歷史峰值覆寫成當下觀眾數（計數倒退）。
                peakViewers: Math.max(reusableExisting.peakViewers ?? 0, stream.viewerCount),
                endedAt: null,
                durationSeconds: null,
              },
            })
          : await tx.streamSession.create({
              data: {
                channelId: channel.id,
                twitchStreamId: stream.id,
                startedAt: stream.startedAt,
                title: stream.title,
                category: stream.gameName,
                avgViewers: stream.viewerCount,
                peakViewers: stream.viewerCount,
              },
            });

        await tx.streamMetric.create({
          data: {
            streamSessionId: session.id,
            viewerCount: stream.viewerCount,
            timestamp: new Date(),
          },
        });
      },
      // 重開補排待辦的 FK 等待比照結束交易（stream-session.service）
      { maxWait: 6000, timeout: 15000 }
    );
  });

  if (abortedUnmonitored) {
    logger.debug("JOB", `頻道已停用，略過 session 建立：${channel.channelName}`);
    return "aborted";
  }
  await invalidateSessionCaches(channel.id, channel.streamerId);
  if (outcome === "created") {
    logger.info("JOB", `新開播：${channel.channelName} - ${stream.title}`);
  } else if (outcome === "reopened") {
    // 重開交易已排重算待辦，喚醒記憶體佇列補撈（待辦 createdAt
    // 已回撥，補撈年齡門檻撈得到）；否則等下一則留言才修正。
    wakePersistedWatchTimeTargets();
    logger.info("JOB", `恢復開播（session 重新開啟）：${channel.channelName} - ${stream.title}`);
  } else {
    logger.debug("JOB", `沿用已開啟 session：${channel.channelName} - ${stream.title}`);
  }
  return outcome;
}

/**
 * 更新進行中的 StreamSession（優化版：使用已有的 session 物件）
 */
export async function updateStreamSession(
  activeSession: {
    id: string;
    peakViewers: number | null;
    avgViewers: number | null;
    title: string | null;
    category: string | null;
  },
  stream: {
    title: string;
    gameName: string;
    viewerCount: number;
  },
  shouldSampleMetric: boolean
): Promise<void> {
  // 計算數值（避免每次都 count stream_metrics）
  const newPeak = Math.max(activeSession.peakViewers || 0, stream.viewerCount);
  const now = new Date();
  // shouldSampleMetric 由 doExecute 依本輪觸發時間統一決定

  // 以 EMA 近似更新平均值，避免高成本 count 查詢
  const currentAvg = activeSession.avgViewers;
  const newAvg =
    currentAvg === null
      ? stream.viewerCount
      : Math.round(currentAvg * 0.8 + stream.viewerCount * 0.2);

  const hasBaseChanges =
    activeSession.title !== stream.title ||
    activeSession.category !== stream.gameName ||
    (activeSession.peakViewers || 0) !== newPeak;
  const shouldUpdateAvg = shouldSampleMetric || currentAvg === null;

  if (!hasBaseChanges && !shouldUpdateAvg && !shouldSampleMetric) {
    return;
  }

  await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_UPDATE, async () => {
    // 直接更新
    const updated = await prisma.streamSession.updateMany({
      where: { id: activeSession.id, endedAt: null }, // 已結束不覆寫真平均
      data: {
        title: stream.title,
        category: stream.gameName,
        ...(shouldSampleMetric || currentAvg === null ? { avgViewers: newAvg } : {}),
        peakViewers: newPeak,
      },
    });

    if (shouldSampleMetric && updated.count > 0) {
      await prisma.streamMetric.create({
        data: {
          streamSessionId: activeSession.id,
          viewerCount: stream.viewerCount,
          timestamp: now,
        },
      });
    }
  });
}

/** session 建立/結束後清 channel/streamer 快取 */
async function invalidateSessionCaches(
  channelId: string,
  streamerId?: string | null
): Promise<void> {
  try {
    await cacheManager.invalidateTag(`channel:${channelId}`);
    if (streamerId) {
      await cacheManager.invalidateTag(`streamer:${streamerId}`);
    }
  } catch (error) {
    logger.warn("JOB", "失效 session 相關快取失敗", error);
  }
}

/** 回傳本次是否真的結束（已被其他路徑結束時 false，計數用）。 */
export async function endStreamSessionJob(
  activeSession: { id: string; startedAt: Date },
  endedAtOverride?: Date,
  channel?: { id: string; streamerId?: string | null }
): Promise<boolean> {
  // 結束語意（上限/真平均/條件寫入）集中 stream-session.service；
  // 重開台切分以新場次 startedAt 結束舊 session 由 endedAtOverride 傳入。
  // 閘門不可重入，由呼叫端（此處）持有。
  const result = await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_END, () =>
    endStreamSession(
      omitUndefined<Parameters<typeof endStreamSession>[0]>({
        session: activeSession,
        endedAtOverride,
      })
    )
  );

  if (result.ended) {
    // 結束交易已排關台前留言者的重算待辦，喚醒記憶體佇列補撈；
    // 下播後該頻道停聽、全站安靜時，否則待辦等下一則留言才修正。
    wakePersistedWatchTimeTargets();
    logger.info(
      "JOB",
      `下播: Session ${activeSession.id} (${Math.floor(result.durationSeconds / 60)} 分鐘)`
    );
  }
  if (channel) {
    await invalidateSessionCaches(channel.id, channel.streamerId);
  }
  return result.ended;
}
