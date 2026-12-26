import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { parseRawRows } from "../db/raw-rows";
import { prisma } from "../db/prisma";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { withQueryLabel } from "../db/query-label";
import { logger } from "../utils/logger";
import { importPLimit, type LimitRunner } from "../utils/esm-import";
import {
  getActiveDaysWindowStarts,
  LIFETIME_BATCH_CHUNK_SIZE,
  lifetimeStatsAggregator,
} from "../services/lifetime-stats-aggregator.service";
import { refreshViewerChannelSummaryForViewer } from "../services/viewer-summary-refresh.service";
import { queueViewerSummaryRefresh } from "../services/summary-refresh-queue.service";
import "./summary-refresh-wiring";
import { armJobStuckWatchdog, recordJobRun } from "../utils/job-status";
import { retryDatabaseOperation } from "../utils/db-retry";

const JOB_STATUS_NAME = "update-lifetime-stats";

// 批次處理大小
const BATCH_SIZE = 50;

// 查詢批次大小（避免一次性 findMany 造成記憶體尖峰）
const TARGET_QUERY_BATCH_SIZE = 2000;
const TARGET_FLUSH_SIZE = 5000;

// stale 查詢的載入上限。首次部署/停機/連續逾時後不一致
// 配對可接近全表，無 LIMIT 會整份載入記憶體（heap 上限 460MB）且 stale
// 處理只用 60% 時間預算、載入大多白做。已按 updatedAt ASC 排序，沒輪到
// 的隔天優先，不會 starvation。常數即可：這是記憶體安全閥，不是運維調參。
const STALE_TARGET_LIMIT = 20000;

// 限制並行度，避免同時發送過多 DB 查詢
const CONCURRENCY_LIMIT = 5;
// 只管每日增量 cron：全量（fullUpdate）是離線腳本人工確認後執行，
// 不受時限截斷（見 runLifetimeStatsUpdate）。
const MAX_RUNTIME_MS = readEnv("LIFETIME_UPDATE_MAX_RUNTIME_MS");

// 完成檢查點。增量窗口原本固定回看 26 小時，漏跑一輪
// （部署剛好卡在 02:00 前後、逾時未處理完）後，超出窗口的配對
// trackingDays/longestStreakDays/排名就停在舊值（stale collector 只補
// activeDays/streak）。改為把「上次完整跑完的增量輪次開始時刻」存進
// SystemSetting（比照 aggregate-daily-messages / data-retention 的水印
// 慣例，無 migration）：下輪除了照舊跑 26 小時 fresh 窗口，再補跑
// [檢查點-1h, fresh 起點) 的 backfill 區間，回看上限 4 天防無限回看。
export const LIFETIME_STATS_CHECKPOINT_KEY = "lifetime_stats_processed_before";
const FRESH_WINDOW_MS = 26 * 60 * 60 * 1000;
const MAX_LOOKBACK_MS = 4 * 24 * 60 * 60 * 1000;
// 檢查點讀取時往前重疊 1 小時：寫入端 updatedAt 是交易開始時刻，
// 一列可能 updatedAt 略早於檢查點、卻在檢查點之後才 commit 而被該輪
// 收集漏掉；重疊區間讓下輪補到。不要用 2 小時：正常日檢查點約在
// 24 小時前，cp-2h≈now-26h，cron 抖動會讓 backfill 每天空跑。
const CHECKPOINT_OVERLAP_MS = 60 * 60 * 1000;
// 補跑是補救工作，不可吃掉 fresh 與 stale 的時間（比照 stale 60% 原則）：
// backfill 截止於總時限 40%，stale 維持 60%，排名/摘要用剩餘。
const BACKFILL_BUDGET_RATIO = 0.4;
const STALE_BUDGET_RATIO = 0.6;

// 防止重疊執行（封裝為 object，避免模組級可變原始值）
const lifetimeStatsState = { isRunning: false };

function appendPairTarget(targets: Set<string>, viewerId: string, channelId: string): void {
  targets.add(`${viewerId}|${channelId}`);
}

async function collectTargetsFromDailyStats(
  targets: Set<string>,
  where?: Prisma.ViewerChannelDailyStatWhereInput,
  shouldStop: () => boolean = () => false,
  onFlush?: () => Promise<void>,
  processedPairs: Set<string> = new Set()
): Promise<void> {
  let cursorId: string | undefined;

  while (true) {
    if (shouldStop()) break;

    const rows = await prisma.viewerChannelDailyStat.findMany({
      // keyset 分頁，游標列被刪不提早結束
      where: { ...where, ...(cursorId ? { id: { gt: cursorId } } : {}) },
      select: {
        id: true,
        viewerId: true,
        channelId: true,
      },
      orderBy: { id: "asc" },
      take: TARGET_QUERY_BATCH_SIZE,
    });

    if (rows.length === 0) break;

    for (const row of rows) {
      if (!processedPairs.has(`${row.viewerId}|${row.channelId}`)) {
        appendPairTarget(targets, row.viewerId, row.channelId);
      }

      if (onFlush && targets.size >= TARGET_FLUSH_SIZE) {
        await onFlush();
      }
    }

    cursorId = rows[rows.length - 1]?.id;
    if (rows.length < TARGET_QUERY_BATCH_SIZE) break;
  }
}

async function collectTargetsFromMessageAgg(
  targets: Set<string>,
  where?: Prisma.ViewerChannelMessageDailyAggWhereInput,
  shouldStop: () => boolean = () => false,
  onFlush?: () => Promise<void>,
  processedPairs: Set<string> = new Set()
): Promise<void> {
  let cursorId: string | undefined;

  while (true) {
    if (shouldStop()) break;

    const rows = await prisma.viewerChannelMessageDailyAgg.findMany({
      where: { ...where, ...(cursorId ? { id: { gt: cursorId } } : {}) },
      select: {
        id: true,
        viewerId: true,
        channelId: true,
      },
      orderBy: { id: "asc" },
      take: TARGET_QUERY_BATCH_SIZE,
    });

    if (rows.length === 0) break;

    for (const row of rows) {
      if (!processedPairs.has(`${row.viewerId}|${row.channelId}`)) {
        appendPairTarget(targets, row.viewerId, row.channelId);
      }

      if (onFlush && targets.size >= TARGET_FLUSH_SIZE) {
        await onFlush();
      }
    }

    cursorId = rows[rows.length - 1]?.id;
    if (rows.length < TARGET_QUERY_BATCH_SIZE) break;
  }
}

/**
 * AA +：增量更新只挑 26 小時內有變動的配對，
 * 但 currentStreakDays / activeDaysLast30 / activeDaysLast90 是「相對於現在」
 * 的欄位：viewer 停看之後沒有新資料，這些值永遠不會下降。
 * - streak 將斷：currentStreakDays > 0 且最後活動日（daily_stats ∪ message_daily_aggs
 *   的最大 date）早於昨天 UTC 午夜（或沒有活動）。重算後 streak 歸零就自然離開集合。
 * 以前用 lastWatchedAt 判斷，但之後 lastWatchedAt 只計觀看日，
 *   streak 卻是「任何活動日」，純聊天的連續天數會被每天誤判 stale；改用與 aggregator
 *   streak 相同的 active_dates 定義。
 * - activeDays 不一致：直接用與 aggregator 相同定義重算最近 90 天的
 *   cnt30/cnt90，只挑與 lifetime 現值不一致的配對。重算後值相等就離開
 *   集合，不會像加寬邊界窗口那樣同一配對連續 34 天重算；沒處理到的
 *   配對仍不一致、隔天還在集合裡，依 updatedAt 由舊到新處理避免 starvation。
 *   漏跑幾天也自我修復，不需要窗口或 statsComputedAt migration。
 */
async function collectStaleTargets(
  targets: Set<string>,
  shouldStop: () => boolean = () => false
): Promise<boolean> {
  // 回傳是否達 STALE_TARGET_LIMIT（可能還有剩餘未收集）。
  let limitReached = false;
  const now = new Date();
  const todayUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const yesterdayUtcMidnight = new Date(todayUtcMidnight - 24 * 60 * 60 * 1000);

  if (!shouldStop()) {
    // 以前 -30/-90 天配 >= 是 31/91 天；改用與 aggregator 相同的
    // getActiveDaysWindowStarts（-29/-89 天，含今天剛好 30/90 天），定義一致才不會誤判 stale
    const { thirtyDaysAgo, ninetyDaysAgo } = getActiveDaysWindowStarts(now);
    const mismatched = parseRawRows(
      "update-lifetime-mismatched",
      z.object({ viewerId: z.string(), channelId: z.string() }),
      await withQueryLabel("update-lifetime-stats:mismatched", () =>
        prisma.$queryRaw(Prisma.sql`
      WITH active_dates AS (
        SELECT "viewerId", "channelId", date AS d
        FROM viewer_channel_daily_stats
        WHERE date >= ${ninetyDaysAgo}::date
        UNION
        SELECT "viewerId", "channelId", date AS d
        FROM viewer_channel_message_daily_aggs
        WHERE date >= ${ninetyDaysAgo}::date
      ),
      counts AS (
        SELECT
          "viewerId",
          "channelId",
          COUNT(*) FILTER (WHERE d >= ${thirtyDaysAgo}::date) AS cnt30,
          COUNT(*) AS cnt90,
          MAX(d) AS last_d
        FROM active_dates
        GROUP BY "viewerId", "channelId"
      )
      SELECT ls."viewerId" AS "viewerId", ls."channelId" AS "channelId"
      FROM viewer_channel_lifetime_stats ls
      LEFT JOIN counts c
        ON c."viewerId" = ls."viewerId" AND c."channelId" = ls."channelId"
      WHERE COALESCE(c.cnt30, 0) <> ls."activeDaysLast30"
         OR COALESCE(c.cnt90, 0) <> ls."activeDaysLast90"
         -- streak 將斷 = 最後活動日早於昨天（90 天內無活動時 c 為 NULL）
         OR (
           ls."currentStreakDays" > 0
           AND (c.last_d IS NULL OR c.last_d::date < ${yesterdayUtcMidnight}::date)
         )
      ORDER BY ls."updatedAt" ASC, ls."viewerId" ASC, ls."channelId" ASC
      LIMIT ${STALE_TARGET_LIMIT}
    `)
      )
    );
    if (mismatched.length >= STALE_TARGET_LIMIT) {
      limitReached = true;
      logger.warn(
        "CronJob",
        `Lifetime Stats stale 配對達上限 ${STALE_TARGET_LIMIT}，可能還有剩餘，隔天依 updatedAt 優先處理`
      );
    }
    for (const row of mismatched) {
      appendPairTarget(targets, row.viewerId, row.channelId);
    }
  }
  return limitReached;
}

interface CheckpointState {
  /** 有效的既有檢查點；缺失/損壞/未來值/讀取失敗時為 null */
  checkpoint: Date | null;
  /**
   * backfill 回看起點（[lookbackFrom, freshFrom) 為補跑區間）；
   * 等於 freshFrom 表示不需補跑；讀取失敗時為 null（跳過補跑且不推進，
   * 避免跳過未知缺口）。
   */
  lookbackFrom: Date | null;
  readFailed: boolean;
}

/**
 * 讀取完成檢查點並算出 backfill 回看起點。
 * 缺失/損壞/未來值一律回看滿 4 天直到第一次成功推進：若退回 26 小時，
 * 首次部署第一輪失敗（檢查點仍缺失）後第二輪成功推進，會把第一輪的
 * 失敗區間蓋掉。有效檢查點早於 4 天上限時截斷並 warn 缺口範圍，
 * 該缺口在推進後即被掩蓋，需手動 full update 才能補齊。
 */
async function readCheckpoint(startTime: number, freshFrom: Date): Promise<CheckpointState> {
  const lookbackFloor = new Date(startTime - MAX_LOOKBACK_MS);
  let setting: { value: string } | null;
  try {
    setting = await prisma.systemSetting.findUnique({
      where: { key: LIFETIME_STATS_CHECKPOINT_KEY },
      select: { value: true },
    });
  } catch (error) {
    logger.warn("CronJob", "Lifetime Stats 檢查點讀取失敗，本輪只跑 26 小時窗口且不推進", error);
    return { checkpoint: null, lookbackFrom: null, readFailed: true };
  }

  if (!setting) {
    logger.info("CronJob", "Lifetime Stats 檢查點不存在（首次執行），回看 4 天補跑");
    return { checkpoint: null, lookbackFrom: lookbackFloor, readFailed: false };
  }

  const parsed = new Date(setting.value);
  if (Number.isNaN(parsed.getTime()) || parsed.getTime() > startTime) {
    logger.warn(
      "CronJob",
      `Lifetime Stats 檢查點值無效（${setting.value}），回看 4 天補跑，成功後覆寫`
    );
    return { checkpoint: null, lookbackFrom: lookbackFloor, readFailed: false };
  }

  const desired = new Date(Math.min(freshFrom.getTime(), parsed.getTime() - CHECKPOINT_OVERLAP_MS));
  if (desired.getTime() < lookbackFloor.getTime()) {
    logger.warn(
      "CronJob",
      `Lifetime Stats 檢查點 ${parsed.toISOString()} 早於 4 天回看上限，` +
        `缺口 ${desired.toISOString()} ~ ${lookbackFloor.toISOString()} 不會補跑，` +
        `該區間配對可能停在舊值，如需補齊請手動跑 full update`
    );
    return { checkpoint: parsed, lookbackFrom: lookbackFloor, readFailed: false };
  }
  return { checkpoint: parsed, lookbackFrom: desired, readFailed: false };
}

export const updateLifetimeStatsJob = (): ScheduledTask => {
  // 台北時間每天 02:30 執行。程序 TZ=UTC，
  // 須明示 timezone，否則實際是台北上午 10:30 與尖峰搶連線；
  // 02:30 避開 sync-videos 的 18:00 UTC（台北 02:00）整點，
  // 20 分鐘時限內跑完、趕在 data-retention 03:00 前。
  // 注意：streak/activeDays 以 UTC 日計算，排程由台北 10:00 移到
  // 02:30 後，斷掉的 streak 歸零延遲約 8 小時（前一晚觀看則早
  // 約 8 小時計入），屬已知取捨。
  return cron.schedule(
    "30 2 * * *",
    async () => {
      await runLifetimeStatsUpdate();
    },
    { timezone: "Asia/Taipei" }
  );
};

// runLifetimeStatsUpdate 拆分（eslint complexity/max-lines
// 豁免移除）。跨階段可變狀態封裝為 state（每輪新建、建在 try 外供 catch
// 讀計數）；limit 在 try 內 importPLimit 後以參數傳入，不可移出 try
// （載入失敗時 isRunning 須能重置、failed 須 +1）。集合欄位 readonly，
// 防 同參照清空被換參照回退。各階段 log/await 順序逐字搬移。
interface LifetimeRunState {
  readonly fullUpdate: boolean;
  readonly startTime: number;
  readonly shouldStop: () => boolean;
  readonly affectedChannels: Set<string>;
  readonly affectedViewers: Set<string>;
  // fresh/backfill 處理到的頻道（stale 加入前快照）：排名失敗只有這些
  // 頻道擋推進，stale-only 頻道擋了下輪也不會再被選中、沒有好處。
  readonly changedChannels: Set<string>;
  // 檢查點不推進的原因（僅增量模式使用）。fresh/backfill
  // 收集或處理截斷、配對失敗、changed 頻道排名失敗/截斷都會擋推進；
  // stale（值仍不一致、隔天 mismatch query 會再選中）與摘要（失敗或
  // 逾時未處理者皆已排 follow-sync 重試佇列）不擋。排名無重試
  // 佇列所以擋，摘要有佇列所以不擋：擋推進只會讓 backfill 逐日累積
  // 到 4 天上限丟缺口，且 stale-only 觀眾不會因擋推進被再選中。
  readonly checkpointBlockReasons: string[];
  checkpointState: CheckpointState | null;
  // job-status 計數（單位=配對）。排名/摘要失敗、stale
  // 未跑完、檢查點寫入失敗不混入 failed 單位，改以 incomplete 降 partial。
  processed: number;
  pairFailed: number;
  timedOut: boolean;
  rankingOrSummaryFailed: boolean;
  staleIncomplete: boolean;
  checkpointWriteFailed: boolean;
  lastError: unknown;
}

// 回傳失敗數與是否截斷，供檢查點推進判定；
// 全域 timedOut 維持既有 log 語意（stale/backfill 截斷也算部分完成）。
async function processTargets(
  state: LifetimeRunState,
  limit: LimitRunner,
  targetSet: Set<string>,
  totalHint?: number,
  stopCheck: () => boolean = state.shouldStop
): Promise<{ failedCount: number; truncated: boolean }> {
  let failedCount = 0;
  let truncated = false;
  if (targetSet.size === 0) {
    return { failedCount, truncated };
  }

  // 同觀眾配對合併為批次交易（aggregator 每 50 配對一交易、
  // 分組查詢、多列 upsert），跨觀眾經 limit 並行串流；同觀眾
  // 不再逐配對互等同一把 per-viewer advisory lock。失敗計數
  // 維持逐配對語意（batch 回傳逐配對結果，毒丸由 aggregator
  // 逐配對 fallback 隔離），processed 含失敗、不含逾時跳過者。
  // 時限在每批（50 配對）開始前檢查，逾時跳過其餘配對。
  const targetsByViewer = new Map<string, string[]>();
  for (const target of targetSet) {
    const viewerId = target.split("|")[0] ?? target;
    const group = targetsByViewer.get(viewerId);
    if (group) {
      group.push(target);
    } else {
      targetsByViewer.set(viewerId, [target]);
    }
  }

  const processViewerGroup = async (targets: string[]): Promise<void> => {
    const viewerId = targets[0]?.split("|")[0] ?? "";
    const channelIds: string[] = [];
    for (const target of targets) {
      const channelId = target.split("|")[1];
      if (!viewerId || !channelId) {
        failedCount += 1;
        state.pairFailed += 1;
        state.lastError = new Error(`Invalid lifetime stats target: ${target}`);
        state.processed += 1;
      } else {
        channelIds.push(channelId);
      }
    }

    for (let i = 0; i < channelIds.length; i += LIFETIME_BATCH_CHUNK_SIZE) {
      if (stopCheck()) {
        state.timedOut = true;
        truncated = true;
        return;
      }
      const chunk = channelIds.slice(i, i + LIFETIME_BATCH_CHUNK_SIZE);
      try {
        // 全量模式的整塊重試與毒丸 fallback 在 aggregator 內處理
        const { succeeded, failed } = await lifetimeStatsAggregator.aggregateStatsBatch(
          viewerId,
          chunk,
          { preventDecreases: !state.fullUpdate }
        );
        for (const channelId of succeeded) {
          state.affectedChannels.add(channelId);
        }
        if (succeeded.length > 0) {
          state.affectedViewers.add(viewerId);
        }
        for (const { error } of failed) {
          failedCount += 1;
          state.pairFailed += 1;
          state.lastError = error;
        }
      } catch (error) {
        // batch 本身拋錯（非逐配對結果）整批計失敗，不中止 job
        failedCount += chunk.length;
        state.pairFailed += chunk.length;
        state.lastError = error;
      }
      const processedBefore = state.processed;
      state.processed += chunk.length;
      // 跨 100 門檻就 log（批次 processed 一次跳多筆，% 100 會跳過）
      if (Math.floor(state.processed / 100) > Math.floor(processedBefore / 100)) {
        logger.info(
          "CronJob",
          `已處理 ${state.processed}${totalHint ? `/${totalHint}` : ""} 組配對...`
        );
      }
    }
  };

  await Promise.all(
    Array.from(targetsByViewer.values()).map((targets) => limit(() => processViewerGroup(targets)))
  );

  if (truncated) {
    logger.warn(
      "CronJob",
      `Lifetime Stats 更新達到執行時間上限，已處理 ${state.processed}/${totalHint ?? targetSet.size}`
    );
  }
  if (failedCount > 0) {
    logger.warn(
      "CronJob",
      `Lifetime Stats 本階段 ${failedCount}/${targetSet.size} 組配對更新失敗，繼續處理其餘配對`
    );
  }
  return { failedCount, truncated };
}

async function runFullUpdate(state: LifetimeRunState, limit: LimitRunner): Promise<void> {
  const targets = new Set<string>();
  // processedPairs
  // 跨 flush/跨 daily 與 message 兩來源去重，整輪保留。實測（Node
  // --expose-gc、50 萬筆）約 325B/配對（雙 UUID 字串 73 字元＋Set
  // 條目）：10 萬組約 32MB、50 萬組約 155MB、100 萬組約 310MB；
  // affectedViewers 同樣整輪保留、約 141B/觀眾。配對數隨註冊用戶
  // 成長（Viewer 列只在登入時建立），不隨聊天室人數；目前量級遠低
  // 於風險門檻，不改 hash Set（碰撞=靜默略過配對）或 SQL 串流
  // （效能未驗證）。若未來全量 OOM，腳本以 node
  // --max-old-space-size=<MB> 加大 heap 重跑（docker exec 與 server
  // 共用容器記憶體上限）；屆時再做按 viewer 分頁的續跑游標，
  // 去重只需一頁記憶體。進度 log 的已處理數即 processedPairs 大小，
  // 不另設門檻 warn（跑到一半看到也無從處置、heap 用盡 Node 直接
  // abort 不會靜默出錯）。
  const processedPairs = new Set<string>();
  const flushTargets = async (): Promise<void> => {
    if (targets.size === 0 || state.shouldStop()) {
      return;
    }
    // collector 持有的是同一個 targets 參照，換新 Set 會讓
    // collector 之後繼續寫進已被取走的舊 Set，第一次 flush 之後的配對全被丟掉；
    // 改為複製後清空同一個 Set。
    const toProcess = new Set(targets);
    targets.clear();
    for (const t of toProcess) processedPairs.add(t);
    await processTargets(state, limit, toProcess);
  };

  // 全量更新：分段收集與分段處理，避免 targets 無上限累積
  await collectTargetsFromDailyStats(
    targets,
    undefined,
    state.shouldStop,
    () => flushTargets(),
    processedPairs
  );
  await collectTargetsFromMessageAgg(
    targets,
    undefined,
    state.shouldStop,
    () => flushTargets(),
    processedPairs
  );
  await flushTargets();
}

async function runFreshPhase(
  state: LifetimeRunState,
  limit: LimitRunner,
  freshFrom: Date
): Promise<Set<string>> {
  const targets = new Set<string>();
  await Promise.all([
    collectTargetsFromDailyStats(targets, { updatedAt: { gte: freshFrom } }, state.shouldStop),
    collectTargetsFromMessageAgg(targets, { updatedAt: { gte: freshFrom } }, state.shouldStop),
  ]);
  // 收集器被 shouldStop 截斷是靜默 break；收集後檢查時限是否已到
  // （零配對但收集被截斷的情況只有這個檢查抓得到）。
  if (state.shouldStop()) {
    state.checkpointBlockReasons.push("fresh 收集逾時截斷");
  }

  logger.info("CronJob", `找到 ${targets.size} 組觀眾-頻道配對需要更新`);
  const freshResult = await processTargets(state, limit, targets, targets.size);
  if (freshResult.failedCount > 0) {
    state.checkpointBlockReasons.push(`fresh 配對失敗 ${freshResult.failedCount} 組`);
  }
  if (freshResult.truncated) {
    state.checkpointBlockReasons.push("fresh 處理逾時截斷");
  }
  return targets;
}

async function runBackfillPhase(
  state: LifetimeRunState,
  limit: LimitRunner,
  checkpointState: CheckpointState,
  targets: Set<string>,
  freshFrom: Date
): Promise<Set<string>> {
  // backfill：[lookbackFrom, freshFrom) 區間，截止於總時限 40%。
  // 正常日 lookbackFrom == freshFrom（檢查點約 24 小時前），不發查詢。
  const backfillTargets = new Set<string>();
  const { lookbackFrom } = checkpointState;
  if (lookbackFrom && lookbackFrom.getTime() < freshFrom.getTime()) {
    const backfillShouldStop = () =>
      Date.now() - state.startTime > MAX_RUNTIME_MS * BACKFILL_BUDGET_RATIO;
    const backfillWhere = { updatedAt: { gte: lookbackFrom, lt: freshFrom } };
    // backfill 收集拋錯比照 stale 降級續跑，不可跳過
    // 後續 stale/排名/摘要（fresh 已寫入卻沒排名會留下半套狀態，補跑
    // 本就不可吃掉 fresh 與 stale）；檢查點仍不推進，下輪重跑涵蓋缺口。
    // 必須 allSettled 等兩個 collector 都結束才 clear：Promise.all 提前
    // reject 時另一邊仍會把配對寫回 Set，stale 會誤排除、沒人處理。
    // fresh 收集拋錯不降級：它是本輪主工作，降級會把主工作沒做藏成
    // failed=0 的 partial。
    const collected = await Promise.allSettled([
      collectTargetsFromDailyStats(backfillTargets, backfillWhere, backfillShouldStop),
      collectTargetsFromMessageAgg(backfillTargets, backfillWhere, backfillShouldStop),
    ]);
    const rejected = collected.find((r) => r.status === "rejected");
    if (rejected?.status === "rejected") {
      state.lastError = rejected.reason;
      state.checkpointBlockReasons.push("backfill 收集失敗");
      backfillTargets.clear();
      logger.warn(
        "CronJob",
        "Lifetime Stats backfill 配對收集失敗，跳過本輪 backfill 階段",
        rejected.reason
      );
      return backfillTargets;
    }
    if (backfillShouldStop()) {
      state.checkpointBlockReasons.push("backfill 收集逾時截斷");
    }
    for (const target of targets) {
      backfillTargets.delete(target);
    }
    if (backfillTargets.size > 0) {
      logger.info(
        "CronJob",
        `找到 ${backfillTargets.size} 組 backfill 配對需要補跑` +
          `（${lookbackFrom.toISOString()} ~ ${freshFrom.toISOString()}）`
      );
      const backfillResult = await processTargets(
        state,
        limit,
        backfillTargets,
        backfillTargets.size,
        backfillShouldStop
      );
      if (backfillResult.failedCount > 0) {
        state.checkpointBlockReasons.push(`backfill 配對失敗 ${backfillResult.failedCount} 組`);
      }
      if (backfillResult.truncated) {
        state.checkpointBlockReasons.push("backfill 處理逾時截斷");
      }
    }
  }
  return backfillTargets;
}

async function runStalePhase(
  state: LifetimeRunState,
  limit: LimitRunner,
  targets: Set<string>,
  backfillTargets: Set<string>
): Promise<void> {
  // stale 配對（streak/activeDays
  // 隨時間下降）在 changed 配對之後處理，但只用總時間上限的 60%：
  // 排名與摘要刷新共用同一個 shouldStop，stale 把時間吃完會害
  // changed 配對的排名/摘要也被截斷。stale 沒處理完的部分值仍
  // 不一致，隔天還會被選中（updatedAt 舊的優先），不會遺失。
  const staleShouldStop = () => Date.now() - state.startTime > MAX_RUNTIME_MS * STALE_BUDGET_RATIO;
  const staleTargets = new Set<string>();
  try {
    if (staleShouldStop()) {
      // 已過 60% 預算直接不查 stale，不可算完整成功。
      state.staleIncomplete = true;
    }
    if (await collectStaleTargets(staleTargets, staleShouldStop)) {
      state.staleIncomplete = true;
    }
  } catch (error) {
    state.staleIncomplete = true;
    state.lastError = error;
    // stale 收集拋錯不可跳過後續排名/摘要/檢查點
    // 寫入；stale 本就不擋推進，記 warn 後跳過本輪 stale 階段。
    staleTargets.clear();
    logger.warn("CronJob", "Lifetime Stats stale 配對收集失敗，跳過本輪 stale 階段", error);
  }
  for (const target of targets) {
    staleTargets.delete(target);
  }
  for (const target of backfillTargets) {
    staleTargets.delete(target);
  }
  if (staleTargets.size > 0) {
    logger.info("CronJob", `找到 ${staleTargets.size} 組 stale 配對需要更新`);
    const staleResult = await processTargets(
      state,
      limit,
      staleTargets,
      staleTargets.size,
      staleShouldStop
    );
    if (staleResult.truncated) {
      state.staleIncomplete = true;
    }
  }
}

async function runIncrementalUpdate(state: LifetimeRunState, limit: LimitRunner): Promise<void> {
  // 增量更新：fresh 窗口照舊回看 26 小時，之後
  // 再補跑檢查點涵蓋的 backfill 區間。分段而非單一加寬窗口：
  // 配對依 id 順序處理，單一加寬窗口逾時後下輪從同一段開頭重做、
  // 尾端更輪不到，且補跑吃滿時限會害當天 fresh 配對也沒排名。
  const freshFrom = new Date(state.startTime - FRESH_WINDOW_MS);
  const checkpointState = await readCheckpoint(state.startTime, freshFrom);
  state.checkpointState = checkpointState;
  if (checkpointState.readFailed) {
    state.checkpointBlockReasons.push("檢查點讀取失敗");
  }

  const targets = await runFreshPhase(state, limit, freshFrom);
  const backfillTargets = await runBackfillPhase(state, limit, checkpointState, targets, freshFrom);
  // stale 加入前快照 changed 頻道，供排名擋推進判定。
  for (const channelId of state.affectedChannels) {
    state.changedChannels.add(channelId);
  }
  await runStalePhase(state, limit, targets, backfillTargets);
}

async function updateRankings(state: LifetimeRunState, limit: LimitRunner): Promise<void> {
  // 排名開關切換過的冷門頻道不在受影響清單裡，另外挑出併入，
  // 否則百分位與母體永遠停在舊狀態。查詢失敗不擋本輪排名。
  try {
    const inconsistent = await lifetimeStatsAggregator.findRankingInconsistentChannelIds();
    for (const channelId of inconsistent) state.affectedChannels.add(channelId);
  } catch (error) {
    logger.warn("CronJob", "挑選排名不一致頻道失敗，本輪只更新受影響頻道", error);
  }
  logger.info("CronJob", `正在更新 ${state.affectedChannels.size} 個頻道的排名...`);
  const channelArray = Array.from(state.affectedChannels);

  for (let i = 0; i < channelArray.length; i += BATCH_SIZE) {
    if (state.shouldStop()) {
      state.timedOut = true;
      logger.warn("CronJob", `Ranking 更新達到執行時間上限，已處理 ${i}/${channelArray.length}`);
      // 截斷時只剩 stale-only 頻道未處理不擋推進。
      if (channelArray.slice(i).some((channelId) => state.changedChannels.has(channelId))) {
        state.checkpointBlockReasons.push("changed 頻道排名逾時截斷");
      }
      break;
    }

    const batch = channelArray.slice(i, i + BATCH_SIZE);
    // allSettled——單一頻道排名失敗不可跳過後續排名與摘要刷新
    const rankingResults = await Promise.allSettled(
      batch.map((channelId) =>
        limit(() => lifetimeStatsAggregator.updatePercentileRankings(channelId))
      )
    );
    const rankingFailed = rankingResults.filter((r) => r.status === "rejected").length;
    // 只有 fresh/backfill 頻道的排名失敗擋推進。
    const changedRankingFailed = rankingResults.filter((r, idx) => {
      const channelId = batch[idx];
      return (
        r.status === "rejected" && channelId !== undefined && state.changedChannels.has(channelId)
      );
    }).length;
    if (changedRankingFailed > 0) {
      state.checkpointBlockReasons.push(`changed 頻道排名失敗 ${changedRankingFailed} 個`);
    }
    if (rankingFailed > 0) {
      state.rankingOrSummaryFailed = true;
      const firstRejected = rankingResults.find((r) => r.status === "rejected");
      if (firstRejected?.status === "rejected") {
        state.lastError = firstRejected.reason;
      }
      logger.warn(
        "CronJob",
        `Ranking 本批 ${rankingFailed}/${batch.length} 個頻道更新失敗，繼續處理其餘頻道`
      );
    }

    // 批次間延遲
    if (i + BATCH_SIZE < channelArray.length) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function refreshSummaries(state: LifetimeRunState, limit: LimitRunner): Promise<void> {
  // 刷新受影響觀眾的摘要表（viewer_channel_summary）
  const viewerArray = Array.from(state.affectedViewers);
  logger.info("CronJob", `正在刷新 ${viewerArray.length} 位觀眾的頻道摘要...`);

  for (let i = 0; i < viewerArray.length; i += BATCH_SIZE) {
    if (state.shouldStop()) {
      state.timedOut = true;
      // 逾時剩餘觀眾比照失敗路徑全排重試
      // 佇列，否則檢查點照推進、下輪 fresh 窗口/stale mismatch 都不
      // 保證再選中（stale-only 更不會），摘要停在舊值。佇列 Set 去重、
      // 同步逐筆排入時持久化合併為至多兩次寫入，不設上限（超過上限的
      // 部分等於把洞開回來）。不擋檢查點推進、不設
      // rankingOrSummaryFailed：這是延後不是失敗，timedOut 已降 partial。
      // fullUpdate 不受時限（shouldStop 恆 false），此分支只有
      // 增量模式會走到；離線腳本排佇列沒有消費者（timer unref、
      // 腳本未 initRedis、檔案待辦伺服器不重讀），不再假裝已補完。
      const remaining = viewerArray.slice(i);
      for (const viewerId of remaining) {
        queueViewerSummaryRefresh(viewerId);
      }
      logger.warn(
        "CronJob",
        `摘要刷新達到執行時間上限，已處理 ${i}/${viewerArray.length}，` +
          `其餘 ${remaining.length} 位已排入重試佇列`
      );
      break;
    }

    const batch = viewerArray.slice(i, i + BATCH_SIZE);
    // allSettled，失敗的觀眾交給 follow-sync 的 pending 佇列重試。
    // 全量模式先以暫時性錯誤重試吸收（比照配對），仍失敗不排
    // 佇列——離線腳本的佇列沒有消費者，改以 incomplete 回報請重跑。
    const summaryResults = await Promise.allSettled(
      batch.map((viewerId) =>
        limit(() =>
          state.fullUpdate
            ? retryDatabaseOperation(() => refreshViewerChannelSummaryForViewer(viewerId))
            : refreshViewerChannelSummaryForViewer(viewerId)
        )
      )
    );
    let summaryFailed = 0;
    summaryResults.forEach((r, idx) => {
      if (r.status === "rejected") {
        summaryFailed += 1;
        const failedViewerId = batch[idx];
        if (!state.fullUpdate && failedViewerId !== undefined) {
          queueViewerSummaryRefresh(failedViewerId);
        }
      }
    });
    if (summaryFailed > 0) {
      state.rankingOrSummaryFailed = true;
      const firstRejected = summaryResults.find((r) => r.status === "rejected");
      if (firstRejected?.status === "rejected") {
        state.lastError = firstRejected.reason;
      }
      logger.warn(
        "CronJob",
        state.fullUpdate
          ? `摘要刷新本批 ${summaryFailed}/${batch.length} 位觀眾失敗，請重跑完整重算補齊`
          : `摘要刷新本批 ${summaryFailed}/${batch.length} 位觀眾失敗，已排入重試佇列`
      );
    }

    if (i + BATCH_SIZE < viewerArray.length) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function advanceCheckpoint(state: LifetimeRunState): Promise<void> {
  // 檢查點只在增量輪次完整成功時推進，值為本輪開始
  // 時刻（執行期間被更新的列 updatedAt 較晚，下輪窗口必涵蓋；用結束
  // 時刻會跳過收集後、結束前更新的列）。無條件 upsert 不做單調防護：
  // 未來/損壞值必須被覆寫自癒，寫回較舊值也只是讓下輪窗口變寬。
  // fullUpdate 不讀不寫檢查點：全量本就涵蓋一切，手動 full 修完缺口
  // 後下輪增量回看重處理一次無害。
  const { checkpointState } = state;
  if (!state.fullUpdate && checkpointState) {
    if (state.checkpointBlockReasons.length === 0) {
      try {
        const value = new Date(state.startTime).toISOString();
        await prisma.systemSetting.upsert({
          where: { key: LIFETIME_STATS_CHECKPOINT_KEY },
          create: { key: LIFETIME_STATS_CHECKPOINT_KEY, value },
          update: { value },
        });
        logger.info("CronJob", `Lifetime Stats 檢查點已推進至 ${value}`);
      } catch (error) {
        state.checkpointWriteFailed = true;
        state.lastError = error;
        // 寫入失敗不中斷 job：下輪回看窗口較寬，自動重覆蓋。
        logger.error("CronJob", "Lifetime Stats 檢查點寫入失敗，下輪將回看補跑:", error);
      }
    } else {
      logger.warn(
        "CronJob",
        `Lifetime Stats 檢查點不推進（${state.checkpointBlockReasons.join("、")}），` +
          `現有檢查點 ${checkpointState.checkpoint?.toISOString() ?? "無"}，` +
          `下輪回看起點約 ${checkpointState.lookbackFrom?.toISOString() ?? "未知（讀取失敗）"}`
      );
    }
  }
}

function isRunIncomplete(state: LifetimeRunState): boolean {
  return (
    state.timedOut ||
    state.checkpointBlockReasons.length > 0 ||
    state.rankingOrSummaryFailed ||
    state.staleIncomplete ||
    state.checkpointWriteFailed
  );
}

/**
 * 回傳本輪結果供離線腳本對映 exit code（以前例外被吞、逾時也
 * exit 0，操作者無從分辨是否補完）。cron 呼叫端忽略回傳值。
 * incomplete 含配對失敗（isRunIncomplete 不含 pairFailed，不可直接用）。
 */
export interface LifetimeRunResult {
  outcome: "completed" | "incomplete" | "failed" | "skipped";
  processed: number;
  pairFailed: number;
}

export const runLifetimeStatsUpdate = async (fullUpdate = false): Promise<LifetimeRunResult> => {
  // 批次 job 走 job 連線池（cron 與離線腳本皆同）
  if (!isBackgroundDbContext()) {
    return runWithBackgroundDb(() => runLifetimeStatsUpdate(fullUpdate));
  }
  if (lifetimeStatsState.isRunning) {
    logger.warn("CronJob", "Lifetime Stats 更新正在執行中，跳過...");
    return { outcome: "skipped", processed: 0, pairFailed: 0 };
  }

  lifetimeStatsState.isRunning = true;
  logger.info("CronJob", `開始執行 Lifetime Stats 更新 (完整更新: ${fullUpdate})...`);
  const startTime = Date.now();
  const state: LifetimeRunState = {
    fullUpdate,
    startTime,
    // 全量唯一呼叫端是人工確認的離線腳本，受時限
    // 截斷後配對依 id 序重跑永遠輪不到尾端（增量又不下修偏高值），
    // 摘要排佇列在腳本程序也沒有消費者。改為全量不受時限、跑到完；
    // 每筆交易只鎖一位觀眾、並行度不變，拉長的只是總時長，中斷後
    // 從頭重跑。時限只管每日增量 cron。
    shouldStop: fullUpdate ? () => false : () => Date.now() - startTime > MAX_RUNTIME_MS,
    affectedChannels: new Set<string>(),
    affectedViewers: new Set<string>(),
    changedChannels: new Set<string>(),
    checkpointBlockReasons: [],
    checkpointState: null,
    processed: 0,
    pairFailed: 0,
    timedOut: false,
    rankingOrSummaryFailed: false,
    staleIncomplete: false,
    checkpointWriteFailed: false,
    lastError: undefined,
  };

  // 卡住看門狗。shouldStop 旗標只在檢查點生效，await 永不
  // 返回時 isRunning 永久卡住；門檻 = 增量時限 + 15 分收尾寬限
  // （排名/摘要/檢查點在旗標觸發後仍要跑）。fullUpdate 是離線
  // 腳本人工執行、不 recordJobRun，不啟動看門狗。查詢不包
  // withTimeout：stale 聚合合法可慢，交看門狗判卡。
  const disarmWatchdog = fullUpdate
    ? () => {}
    : armJobStuckWatchdog(JOB_STATUS_NAME, MAX_RUNTIME_MS + 15 * 60 * 1000);

  try {
    // 批次並行處理 Stats（修復 N+1 問題）
    // 使用 p-limit 限制並行度
    const { default: pLimit } = await importPLimit();
    const limit = pLimit(CONCURRENCY_LIMIT);

    if (fullUpdate) {
      await runFullUpdate(state, limit);
    } else {
      await runIncrementalUpdate(state, limit);
    }

    await updateRankings(state, limit);
    await refreshSummaries(state, limit);
    await advanceCheckpoint(state);

    if (!fullUpdate) {
      const incomplete = isRunIncomplete(state);
      recordJobRun(JOB_STATUS_NAME, {
        succeeded: Math.max(0, state.processed - state.pairFailed),
        failed: state.pairFailed,
        incomplete,
        error:
          state.lastError ??
          (incomplete
            ? Object.assign(new Error("lifetime stats incomplete"), {
                code: "LIFETIME_INCOMPLETE",
              })
            : undefined),
      });
    }

    const duration = Date.now() - startTime;
    if (state.timedOut) {
      logger.warn("CronJob", `Lifetime Stats 部分完成（超時中止），耗時 ${duration}ms`);
    } else {
      logger.info("CronJob", `Lifetime Stats 更新完成，耗時 ${duration}ms`);
    }
    return {
      outcome: isRunIncomplete(state) || state.pairFailed > 0 ? "incomplete" : "completed",
      processed: state.processed,
      pairFailed: state.pairFailed,
    };
  } catch (error) {
    logger.error("CronJob", "Lifetime Stats 更新失敗:", error);
    if (!fullUpdate) {
      recordJobRun(JOB_STATUS_NAME, {
        succeeded: Math.max(0, state.processed - state.pairFailed),
        failed: state.pairFailed + 1,
        incomplete: isRunIncomplete(state),
        error,
      });
    }
    return { outcome: "failed", processed: state.processed, pairFailed: state.pairFailed };
  } finally {
    disarmWatchdog();
    lifetimeStatsState.isRunning = false;
  }
};
