import { Prisma } from "@prisma/client";
import { z } from "zod";

import { parseRawRows } from "../db/raw-rows";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import { runWithoutRequestContext } from "../utils/request-context";
import { updateViewerWatchTime } from "./watch-time.service";
import { cacheManager } from "../utils/cache-manager";
import { errorCodeOf, isTransientDbError } from "../utils/db-errors";
import { readEnv } from "../config/env-schema";
import {
  BUFFER_OVERFLOW_WARN_INTERVAL_MS,
  WatchTimeRecalculationTarget,
} from "./viewer-message.types";

// 自 viewer-message.repository 拆出，行為與原版完全相同。
// watch-time 重算待辦佇列（記憶體 + DB 持久化補撈）。
// shuttingDown 留在 facade 經 callback 即時讀取。

// 每次重算都重讀該觀眾當天在該頻道的全部訊息，5 秒一次等於
// 活躍聊天者一天內重讀 O(n^2) 筆。拉長到 60 秒（timer 不因新 target 重設，
// 所以這就是同一 target 的最小重算間隔），讀取量約降為 1/12；代價是觀看時數
// 最多晚約 1 分鐘更新，而這個值本身就以分鐘為粒度、儀表板也不是秒級刷新。
// 關機 drainForShutdown 會直接 flush pending targets、不等
// timer，但仍受關機期限限制。target 同時落 DB
// 待辦表 watch_time_recalc_queue（flush 交易內 INSERT、重算交易內
// DELETE），期限內沒算完的不再丟棄、重啟後補撈續跑，也不計入 dropped。
// 60 秒內累積的 target 變多，所以 flush 改為限並行
//（WATCH_TIME_RECALC_CONCURRENCY）。
const WATCH_TIME_RECALC_DEBOUNCE_MS = 60_000;
// 每個 target 是 2 次讀 + 1 個小 transaction；4 條並行在預設連線池內，
// 不會把聊天批次寫入的連線吃光，又能讓關機排水快約 4 倍。
const WATCH_TIME_RECALC_CONCURRENCY = 4;
// 同一配對的最短重算間隔已由上面 60 秒 debounce 保證（timer 不重設、
// flush 結束才排下一輪），但 pending 佇列本身（不同 viewer×channel×日）沒有上限；
// 聊天暴增或重算變慢時會無限累積，每筆又要重掃整天留言。滿了把最舊的
// target 移出記憶體—— 起待辦在 DB 表裡，移出只是延後，之後補撈
// 回來重算，不再遺失（最需要持久化的暴增時刻不能反而刪 DB 列）。
export const WATCH_TIME_PENDING_MAX = readEnv("WATCH_TIME_PENDING_MAX");
// 補撈只取建立已超過 debounce 窗口的待辦——
// 新待辦已由 post-commit enqueue 進記憶體，撈回來只是重複；超過窗口
// 還在表裡的才是崩潰遺留、overflow 延後或 commit 成功但連線斷掉、
// 重排批次被去重擋下而沒進記憶體的待辦。
const WATCH_TIME_QUEUE_REFILL_MIN_AGE_MS = WATCH_TIME_RECALC_DEBOUNCE_MS;
// 待辦只載入 7 天內（date >= 今天 UTC - 6 天）：清除標記 7 天後被
// data-retention 清掉，更舊的待辦重算時沒有 GREATEST 保護，會把
// 保留的時數往下覆寫。過期列由 data-retention 一併清理。
const WATCH_TIME_QUEUE_MAX_AGE_DAYS = 6;
// transient 超限不再刪 DB 待辦（刪了該日該頻道時數不再補算），
// 改把待辦列 createdAt 延後到未來 30 分鐘——createdAt 語意自此是
// 「最早可補撈時間」：refill 的 createdAt < cutoff 條件自動跳過、
// 不占 LIMIT 頁面，重啟/多實例都有效，DB 斷線時 UPDATE 失敗列維持
// 立即可撈（恢復後約一分鐘補撈）。不刪資料後 transient 上限由 30
// 降到 5（約 5 分鐘），毒性 57014 target 不必連試半小時才休息。
// 超過 7 天 date 界線仍由 data-retention 清理，非永不遺失。
const WATCH_TIME_TRANSIENT_MAX_ATTEMPTS = 5;
const WATCH_TIME_TRANSIENT_DEFER_MS = 30 * 60 * 1000;

export interface WatchTimeRecalcQueueDeps {
  isShuttingDown: () => boolean;
}

export class WatchTimeRecalcQueue {
  pendingWatchTimeTargets = new Map<string, WatchTimeRecalculationTarget>();
  watchTimeFlushTimer: NodeJS.Timeout | null = null;
  watchTimeFlushPromise: Promise<number> | null = null;
  watchTimeInFlightCount = 0;
  watchTimeRefillNeeded = false;
  private watchTimePendingDropCount = 0;
  private lastWatchTimePendingWarnAt = 0;

  constructor(private deps: WatchTimeRecalcQueueDeps) {}

  enqueueWatchTimeTargets(targets: Iterable<WatchTimeRecalculationTarget>): void {
    for (const target of targets) {
      const key = `${target.viewerId}:${target.channelId}:${target.date.getTime()}`;
      // 已在佇列的配對只覆寫不增量；新配對滿了就丟最舊（Map 插入序）。
      if (
        !this.pendingWatchTimeTargets.has(key) &&
        this.pendingWatchTimeTargets.size >= WATCH_TIME_PENDING_MAX
      ) {
        const oldest = this.pendingWatchTimeTargets.keys().next().value;
        if (oldest !== undefined) {
          this.pendingWatchTimeTargets.delete(oldest);
          this.logWatchTimePendingOverflow();
        }
      }
      this.pendingWatchTimeTargets.set(key, target);
    }

    this.scheduleWatchTimeFlush();
  }

  scheduleWatchTimeFlush(): void {
    if (this.deps.isShuttingDown() || this.watchTimeFlushTimer) {
      return;
    }

    this.watchTimeFlushTimer = setTimeout(() => {
      this.watchTimeFlushTimer = null;
      // timer 可能繼承排程請求的 context，清掉再 flush。
      void runWithoutRequestContext(() => this.flushPendingWatchTimeTargets());
    }, WATCH_TIME_RECALC_DEBOUNCE_MS);

    this.watchTimeFlushTimer.unref?.();
  }

  /**
   * 啟動時呼叫，只排 timer 不碰 DB——timer
   * 到期的 flush 會先補撈 DB 待辦表裡崩潰/部署遺留的 target 再重算。
   * 由 server.ts 啟動流程呼叫，避免 constructor 副作用影響測試。
   */
  resumePersistedWatchTimeTargets(): void {
    this.watchTimeRefillNeeded = true;
    this.scheduleWatchTimeFlush();
  }

  // 從 DB 待辦表補撈不在記憶體的舊 target（崩潰遺留、overflow
  // 延後、commit 成功但連線斷掉沒進記憶體者）。補撈不能只在啟動做，
  // 每輪 flush 前都撈。撈滿一頁或撈失敗時標記 watchTimeRefillNeeded，
  // 本輪結束再排下一輪。待辦表穩態只有最近一輪的 target，全表掃描
  // 成本低，不另建索引。
  async refillWatchTimeTargetsFromDb(): Promise<void> {
    const room = WATCH_TIME_PENDING_MAX - this.pendingWatchTimeTargets.size;
    if (room <= 0) {
      this.watchTimeRefillNeeded = true;
      return;
    }
    const now = new Date();
    const createdBefore = new Date(now.getTime() - WATCH_TIME_QUEUE_REFILL_MIN_AGE_MS);
    const minDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    minDate.setUTCDate(minDate.getUTCDate() - WATCH_TIME_QUEUE_MAX_AGE_DAYS);
    try {
      const rows = parseRawRows(
        "watch-time-recalc-queue-refill",
        z.object({ viewerId: z.string(), channelId: z.string(), date: z.string() }),
        await prisma.$queryRaw(Prisma.sql`
        SELECT "viewerId", "channelId", date::text AS date
        FROM watch_time_recalc_queue
        WHERE "createdAt" < ${createdBefore}::timestamptz
          AND date >= ${minDate.toISOString().slice(0, 10)}::date
        ORDER BY "createdAt" ASC
        LIMIT ${room}::integer
      `)
      );
      let added = 0;
      for (const row of rows) {
        const date = new Date(`${row.date}T00:00:00.000Z`);
        const key = `${row.viewerId}:${row.channelId}:${date.getTime()}`;
        if (!this.pendingWatchTimeTargets.has(key)) {
          this.pendingWatchTimeTargets.set(key, {
            viewerId: row.viewerId,
            channelId: row.channelId,
            date,
          });
          added += 1;
        }
      }
      this.watchTimeRefillNeeded = rows.length >= room;
      if (added > 0) {
        logger.info("ViewerMessage", `Watch-time 待辦補撈 ${added} 筆（DB 持久化佇列）`);
      }
    } catch (error) {
      this.watchTimeRefillNeeded = true;
      logger.warn("ViewerMessage", "Watch-time 待辦補撈失敗，下一輪再試", error);
    }
  }

  // 重算次數超限放棄時盡力刪 DB 待辦，否則補撈會無限重排毒性
  // target。刪除失敗（DB 斷線）就留著重啟續跑；刪完再查一次 pending，
  // 期間有新訊息 enqueue 的話把待辦補回去（殘餘競態窗口極小：新訊息
  // 的 flush INSERT 在 delete 之後時本來就會留下新列）。
  async deletePersistedWatchTimeTarget(target: WatchTimeRecalculationTarget): Promise<void> {
    const key = `${target.viewerId}:${target.channelId}:${target.date.getTime()}`;
    try {
      await prisma.$executeRaw(Prisma.sql`
        DELETE FROM watch_time_recalc_queue
        WHERE "viewerId" = ${target.viewerId}::text
          AND "channelId" = ${target.channelId}::text
          AND date = ${target.date.toISOString().slice(0, 10)}::date
      `);
      if (this.pendingWatchTimeTargets.has(key)) {
        await prisma.$executeRaw(Prisma.sql`
          INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
          VALUES (${target.viewerId}::text, ${target.channelId}::text, ${target.date
            .toISOString()
            .slice(0, 10)}::date)
          ON CONFLICT DO NOTHING
        `);
      }
    } catch (error) {
      logger.warn("ViewerMessage", "Watch-time 待辦刪除失敗，留待重啟續跑", error);
    }
  }

  // transient 超限延後待辦（見 WATCH_TIME_TRANSIENT_DEFER_MS）。
  // 延後成功後排 unref 喚醒 timer，到期 resume 補撈——否則閒置時
  // pending 為空、refillNeeded 為 false，沒有任何 timer 會喚醒。
  // 新訊息不經此路徑：記憶體 enqueue 立即重算，不受延後影響。
  async deferPersistedWatchTimeTarget(target: WatchTimeRecalculationTarget): Promise<void> {
    try {
      await prisma.$executeRaw(Prisma.sql`
        UPDATE watch_time_recalc_queue
        SET "createdAt" = ${new Date(Date.now() + WATCH_TIME_TRANSIENT_DEFER_MS)}::timestamptz
        WHERE "viewerId" = ${target.viewerId}::text
          AND "channelId" = ${target.channelId}::text
          AND date = ${target.date.toISOString().slice(0, 10)}::date
      `);
      const wakeTimer = setTimeout(() => {
        if (!this.deps.isShuttingDown()) {
          this.resumePersistedWatchTimeTargets();
        }
      }, WATCH_TIME_TRANSIENT_DEFER_MS);
      wakeTimer.unref?.();
    } catch (error) {
      logger.warn("ViewerMessage", "Watch-time 待辦延後失敗，維持立即可補撈", error);
    }
  }

  flushPendingWatchTimeTargets(): Promise<number> {
    if (this.watchTimeFlushPromise) {
      return this.watchTimeFlushPromise;
    }

    let promise!: Promise<number>;
    promise = (async (): Promise<number> => {
      let failed = 0;
      // attempts 超限放棄（刪 DB 待辦）要可觀測，整輪
      // 彙總計數；已有較新 pending 取代者不算放棄。transient
      // 超限改延後待辦不放棄，另計 deferredTransient。
      let abandonedAttempts = 0;
      let deferredTransient = 0;
      let nextIndex = 0;
      const thrownErrorCodes: string[] = [];
      let targets: WatchTimeRecalculationTarget[] = [];
      // - updateViewerWatchTime 會吞錯，改看回傳值才是真實的 failed 計數。
      // - 限並行排水（WATCH_TIME_RECALC_CONCURRENCY）；
      //   watchTimeInFlightCount 逐筆遞減，關機逾時時算延後筆數。
      // - 訊息批次 commit 時就失效過 viewer tag，但觀看時數最多 60 秒後才重算，
      //   中間被重新填入的快取會帶舊時數；重算成功後再失效一次。
      const worker = async (): Promise<void> => {
        for (let target = targets[nextIndex++]; target; target = targets[nextIndex++]) {
          let ok = false;
          let transientFailure = false;
          try {
            ok = await updateViewerWatchTime(target.viewerId, target.channelId, target.date, {
              allowOverwrite: true,
            });
          } catch (error) {
            // 不再逐筆寫 viewer/channel（個人觀看明細）與錯誤原文，
            // 只收集 errorCode，整輪結束後記一筆筆數 + errorCode 分佈。
            transientFailure = isTransientDbError(error);
            thrownErrorCodes.push(errorCodeOf(error) ?? "unknown");
          }
          if (ok) {
            try {
              await cacheManager.invalidateTag(`viewer:${target.viewerId}`);
            } catch (error) {
              logger.warn("ViewerMessage", "Watch-time 重算後失效 viewer 快取失敗", error);
            }
          } else {
            failed += 1;
            // 失敗有限次放回 pending（最多 3 次），不永久少算
            // 暫時性 DB 錯誤不消耗 attempts，改用 transientAttempts
            // 上限（降為 5，超限延後 DB 待辦而非刪除，見上）。
            const attempts = transientFailure ? (target.attempts ?? 0) : (target.attempts ?? 0) + 1;
            const transientAttempts = transientFailure
              ? (target.transientAttempts ?? 0) + 1
              : target.transientAttempts;
            const withinLimit = transientFailure
              ? (transientAttempts ?? 0) <= WATCH_TIME_TRANSIENT_MAX_ATTEMPTS
              : attempts <= 3;
            const key = `${target.viewerId}:${target.channelId}:${target.date.getTime()}`;
            if (withinLimit && !this.deps.isShuttingDown()) {
              if (!this.pendingWatchTimeTargets.has(key)) {
                this.pendingWatchTimeTargets.set(
                  key,
                  omitUndefined<WatchTimeRecalculationTarget>({
                    ...target,
                    attempts,
                    transientAttempts,
                  })
                );
              }
            } else if (!withinLimit && !this.pendingWatchTimeTargets.has(key)) {
              if (transientFailure) {
                deferredTransient += 1;
                // transient 超限延後 DB 待辦、冷卻後補撈重試，
                // 不刪列少算；關機中不延後，列留待重啟立即補撈。
                if (!this.deps.isShuttingDown()) {
                  void this.deferPersistedWatchTimeTarget(target);
                }
              } else {
                abandonedAttempts += 1;
                // attempts 只留記憶體。超限放棄且沒有更新的
                // pending 時盡力刪 DB 待辦，否則補撈無限重排毒性
                // target；關機中 withinLimit 的失敗不刪。
                void this.deletePersistedWatchTimeTarget(target);
              }
            }
          }
          this.watchTimeInFlightCount = Math.max(0, this.watchTimeInFlightCount - 1);
        }
      };
      try {
        // 每輪先補撈 DB 待辦再 claim 記憶體佇列。關機中不補撈
        //（drain 只排記憶體，沒排完的待辦留在 DB 重啟續跑）；補撈
        // await 期間開始關機時，撈進來的 target 由本輪或 drain 處理。
        if (!this.deps.isShuttingDown()) {
          await this.refillWatchTimeTargetsFromDb();
        }
        targets = Array.from(this.pendingWatchTimeTargets.values());
        this.pendingWatchTimeTargets.clear();
        this.watchTimeInFlightCount = targets.length;
        const workerCount = Math.min(WATCH_TIME_RECALC_CONCURRENCY, targets.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        if (abandonedAttempts > 0) {
          logger.error(
            "ViewerMessage",
            `Watch-time 重算放棄 ${abandonedAttempts} 筆（attempts 超限），` +
              `待辦已刪除、時數不再補算`
          );
        }
        if (deferredTransient > 0) {
          logger.warn(
            "ViewerMessage",
            `Watch-time 重算 transient 超限延後 ${deferredTransient} 筆，` +
              `待辦保留、${WATCH_TIME_TRANSIENT_DEFER_MS / 60000} 分鐘後補撈重試`
          );
        }
        if (thrownErrorCodes.length > 0) {
          const codeCounts = new Map<string, number>();
          for (const code of thrownErrorCodes) {
            codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
          }
          logger.error(
            "ViewerMessage",
            `Watch-time 重算失敗 ${thrownErrorCodes.length}/${targets.length} 筆（errorCode：${Array.from(
              codeCounts,
              ([code, count]) => `${code}×${count}`
            ).join(", ")}）`
          );
        }
        return failed;
      } finally {
        this.watchTimeInFlightCount = 0;
        if (this.watchTimeFlushPromise === promise) {
          this.watchTimeFlushPromise = null;
        }
        if (
          !this.deps.isShuttingDown() &&
          (this.pendingWatchTimeTargets.size > 0 || this.watchTimeRefillNeeded)
        ) {
          this.scheduleWatchTimeFlush();
        }
      }
    })();
    this.watchTimeFlushPromise = promise;
    return promise;
  }

  // 與訊息緩衝區溢出同樣節流（BUFFER_OVERFLOW_WARN_INTERVAL_MS）。
  private logWatchTimePendingOverflow(): void {
    this.watchTimePendingDropCount += 1;
    const now = Date.now();

    if (now - this.lastWatchTimePendingWarnAt >= BUFFER_OVERFLOW_WARN_INTERVAL_MS) {
      logger.warn(
        "ViewerMessage",
        `Watch-time 重算佇列已達上限 ${WATCH_TIME_PENDING_MAX}：最近 ${BUFFER_OVERFLOW_WARN_INTERVAL_MS / 1000} 秒內延後了 ${this.watchTimePendingDropCount} 筆最舊 target（待辦在 DB，之後補撈）`
      );
      this.lastWatchTimePendingWarnAt = now;
      this.watchTimePendingDropCount = 0;
    }
  }
}
