/**
 * AEG 拆分：stream-status 逐頻道狀態處理（待確認開播、開播、離線、
 * 並發控制）。ctx.result/runStats 就地修改的並行計數語意不變。
 */

import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { chatListenerManager } from "../services/chat-listener-manager";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";
import { STREAM_STATUS_WRITES_SESSION, STREAM_TRANSITION_GRACE_MS } from "./stream-status-config";
import {
  createStreamSession,
  endStreamSessionJob,
  isDifferentStream,
  updateStreamSession,
} from "./stream-status-sessions";
import type {
  ActiveStreamSession,
  ChannelProcessContext,
  CreateSessionOutcome,
  LiveStreamInfo,
  MonitoredChannel,
  StreamStatusResult,
} from "./stream-status.types";

export async function processChannelStatus(
  channel: MonitoredChannel,
  ctx: ChannelProcessContext
): Promise<void> {
  const { result, runStats } = ctx;
  // 查詢失敗的頻道：跳過整個 task（連 stopListening 也不能跑），保持原狀態
  if (ctx.failedChannelIdSet.has(channel.twitchChannelId)) {
    return;
  }

  // 檢查是否已超時（failed 檢查在前，否則 timeoutSkipped 多算）
  if (ctx.isTimedOut()) {
    runStats.timeoutSkipped++;
    return;
  }

  const stream = ctx.liveStreamMap.get(channel.twitchChannelId);
  const activeSession = ctx.activeSessionMap.get(channel.id);

  try {
    if (await handlePendingTransition(channel, stream, activeSession, result)) {
      return;
    }
    if (stream) {
      await handleLiveChannel(channel, stream, activeSession, ctx);
    } else if (activeSession) {
      await handleOfflineSession(channel, activeSession, result);
    } else {
      // 未開播且無進行中 session
      result.offline++;
    }
  } catch (err) {
    runStats.channelFailures++;
    runStats.lastError = err;
    logger.error("JOB", `處理頻道狀態失敗：${channel.channelName}`, err);
  }
}

/** 寬限期內的待確認開播；回 true 表示本頻道已處理完。 */
async function handlePendingTransition(
  channel: MonitoredChannel,
  stream: LiveStreamInfo | undefined,
  activeSession: ActiveStreamSession | undefined,
  result: StreamStatusResult
): Promise<boolean> {
  // viewerCount=null 時 會改查 Helix；Helix 未收錄新場時 DB 仍 isLive
  // 且 startedAt 在寬限內，不可誤判下播/stopListening。舊場以新 startedAt 結束。
  const pendingStartedAt = channel.currentStreamStartedAt;
  if (
    stream ||
    !channel.isLive ||
    !pendingStartedAt ||
    Date.now() - pendingStartedAt.getTime() < 0 ||
    Date.now() - pendingStartedAt.getTime() >= STREAM_TRANSITION_GRACE_MS
  ) {
    return false;
  }
  if (
    activeSession &&
    STREAM_STATUS_WRITES_SESSION &&
    isDifferentStream(activeSession, {
      id: `channel:${channel.id}:${pendingStartedAt.toISOString()}`,
      startedAt: pendingStartedAt,
    })
  ) {
    // 已被 cleanup 等其他路徑結束時 ended=false，不可計入
    if (await endStreamSessionJob(activeSession, pendingStartedAt, channel)) {
      result.endedSessions++;
    }
  }
  result.online++;
  return true;
}

async function handleLiveChannel(
  channel: MonitoredChannel,
  stream: LiveStreamInfo,
  activeSession: ActiveStreamSession | undefined,
  ctx: ChannelProcessContext
): Promise<void> {
  const { result, runStats } = ctx;
  // 建 session 結果決定計數——停用中止不計 online/newSessions
  // （online 是「監控中且開播」，已停用下一輪連 checked 都不進），
  // 重開舊場計 reopenedSessions、沿用仍開著的只計 online。
  const applyCreateOutcome = (outcome: CreateSessionOutcome): boolean => {
    if (outcome === "aborted") {
      runStats.abortedUnmonitored++;
      return false;
    }
    if (outcome === "created") result.newSessions++;
    if (outcome === "reopened") result.reopenedSessions++;
    return true;
  };
  if (!activeSession) {
    // 新開播：建立 session
    if (STREAM_STATUS_WRITES_SESSION) {
      if (!applyCreateOutcome(await createStreamSession(channel, stream))) return;
    }
    result.online++;
  } else if (STREAM_STATUS_WRITES_SESSION && isDifferentStream(activeSession, stream)) {
    // 兩次輪詢間下播又重開台時，不得把新場次併入舊 session。
    // 舊 session 以新場次的 startedAt 結束（真實下播時間必早於此），再建新 session。
    // authority 非 job（eventsub）時不寫 session，落到下方既有分支。
    if (await endStreamSessionJob(activeSession, stream.startedAt, channel)) {
      result.endedSessions++;
    }
    if (!applyCreateOutcome(await createStreamSession(channel, stream))) return;
    result.online++;
  } else {
    // 持續開播：更新 session 資訊 (直接使用 activeSession 物件，不需再查詢)
    await updateStreamSession(activeSession, stream, ctx.sampleThisRun);
    result.online++;
  }
}

function hasRestartedSinceSnapshot(
  channel: MonitoredChannel,
  current: { isLive: boolean; currentStreamStartedAt: Date | null } | null
): boolean {
  const restartedAt = current?.currentStreamStartedAt ?? null;
  return (
    !!current?.isLive &&
    (!channel.isLive ||
      (restartedAt?.getTime() ?? null) !== (channel.currentStreamStartedAt?.getTime() ?? null))
  );
}

async function handleOfflineSession(
  channel: MonitoredChannel,
  activeSession: ActiveStreamSession,
  result: StreamStatusResult
): Promise<void> {
  // 快照可能已過期（寫入佇列等待期間頻道重開台，EventSub /
  // update-live-status 已把 DB 改成直播中）。動作前重查，與快照
  // 不同才算重開台；未變（仍是舊場 isLive）照常結束，避免永遠關不掉。
  // 唯讀查詢加逾時，永不返回時只讓本頻道計 failure，
  // 不卡住整輪 isRunning（被放棄的讀取之後不會寫入）。
  const current = await withTimeout(
    prisma.channel.findUnique({
      where: { id: channel.id },
      select: { isLive: true, currentStreamStartedAt: true },
    }),
    API_TIMEOUT_MS.LONG,
    "channel recheck timed out"
  );
  if (hasRestartedSinceSnapshot(channel, current)) {
    const restartedAt = current?.currentStreamStartedAt ?? null;
    if (
      restartedAt &&
      STREAM_STATUS_WRITES_SESSION &&
      isDifferentStream(activeSession, {
        id: `channel:${channel.id}:${restartedAt.toISOString()}`,
        startedAt: restartedAt,
      })
    ) {
      if (await endStreamSessionJob(activeSession, restartedAt, channel)) {
        result.endedSessions++;
      }
    }
    result.online++;
    return;
  }
  // 已下播：結束 session (直接使用 activeSession 物件)
  let ended = false;
  if (STREAM_STATUS_WRITES_SESSION) {
    ended = await endStreamSessionJob(activeSession, undefined, channel);
  }
  // 釋放 listener slot
  await chatListenerManager.stopListening(channel.channelName);
  if (ended) {
    result.endedSessions++;
  }
  result.offline++;
}

/**
 * 簡單的並發控制器
 */
export async function runWithConcurrency(
  tasks: Array<() => Promise<void>>,
  limit: number
): Promise<void> {
  if (tasks.length === 0) {
    return;
  }

  const workerCount = Math.max(1, Math.min(limit, tasks.length));
  let nextIndex = 0;

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const taskIndex = nextIndex;
      nextIndex += 1;

      if (taskIndex >= tasks.length) {
        return;
      }

      const task = tasks[taskIndex];
      if (task) await task();
    }
  });

  await Promise.all(workers);
}
