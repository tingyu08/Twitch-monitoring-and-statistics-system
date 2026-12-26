import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";

import { Prisma } from "@prisma/client";
import { z } from "zod";

import { parseRawRows, rawBigIntToNumber } from "../db/raw-rows";
import { prisma } from "../db/prisma";
import { consentVersionThreshold } from "../services/privacy-consent.service";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { withQueryLabel } from "../db/query-label";
import { logger } from "../utils/logger";
import { recordJobRun } from "../utils/job-status";
import { withTimeout } from "../utils/timeout.utils";

const JOB_STATUS_NAME = "watch-time-reconciliation";

// 純唯讀 job，三查詢整包 withTimeout 讓卡住的輪次自己結束、
// 記 failure，不需看門狗。全表 join 合法可能慢，每日 job 不急，
// 門檻取 10 分鐘避免天天誤報；被放棄的查詢仍占連線池至 job 池
// statement_timeout 預設 9 分鐘封頂（刻意短於 10 分鐘
// app 逾時讓 DB 先回 57014；逾時未生效或網路停滯時不受限）。
const QUERY_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 觀看時數每日唯讀對帳（方案見
 * docs/technical/watch-time-single-source.md）。
 *
 * daily 為唯一權威來源（measured/estimated 拆欄、有效值取較大）；
 * lifetime / summary 仍各自增量維護，會與 FLOOR(SUM(daily)/60) 漂移
 * （每日 job 只升不降、歷史偏高待受控全量重算）。本 job 只量測
 * 漂移規模：統計偏高/偏低筆數與最大差異，另查「有訊息但從未
 * 重算的已關閉日」與拆欄不一致列（舊碼在 migration 後寫的列，
 * 寫入時會正規化、換版後補修 SQL 清零）。只 log 彙總告警，
 * 不改任何資料、不記 viewer 明文（只記筆數與差異分鐘）。
 */

// 心跳增量以分鐘差值累加、daily 以秒計，floor 取整可差 1 分鐘，容忍之。
export const RECONCILIATION_TOLERANCE_MINUTES = 1;

// 台北 06:10，排在 lifetime 02:30、retention
// 03:00、token 驗證 04:00、heartbeat cleanup 05:20 之後、
// sync-subscriptions 08:20 之前，減少「等每日 job 同步中」的假性
// 偏低。教訓：程序 TZ=UTC，須明示 timezone。
const RECONCILIATION_CRON = readEnv("WATCH_TIME_RECONCILIATION_CRON") ?? "10 6 * * *";

export interface WatchTimeTableReconciliation {
  table: "lifetime" | "summary";
  totalPairs: number;
  higherPairs: number;
  lowerPairs: number;
  maxHigherDiffMinutes: number;
  maxLowerDiffMinutes: number;
  /** daily 有列但該表無列的配對數（不計入偏低，另行呈現） */
  missingStoredPairs: number;
}

export interface WatchTimeReconciliationResult {
  lifetime: WatchTimeTableReconciliation;
  summary: WatchTimeTableReconciliation;
  zeroWatchClosedDays: number;
  /** watchSeconds 與 GREATEST(measured, estimated) 不一致的列數（不計入 hasDrift） */
  splitInconsistentRows: number;
  hasDrift: boolean;
}

// json_build_object 內的 COUNT/MAX 經 JSON 回 number。
const reconciliationRowSchema = z.object({
  totalPairs: z.number(),
  higherPairs: z.number(),
  lowerPairs: z.number(),
  maxHigherDiffMinutes: z.number().nullable(),
  maxLowerDiffMinutes: z.number().nullable(),
  missingStoredPairs: z.number(),
});
type ReconciliationRow = z.infer<typeof reconciliationRowSchema>;

function toNumber(value: number | null): number {
  return value === null ? 0 : value;
}

const reconciliationCombinedRowSchema = z.object({
  lifetime: reconciliationRowSchema,
  summary: reconciliationRowSchema,
});

function toTableReconciliation(
  table: "lifetime" | "summary",
  row: ReconciliationRow | undefined
): WatchTimeTableReconciliation {
  return {
    table,
    totalPairs: toNumber(row?.totalPairs ?? 0),
    higherPairs: toNumber(row?.higherPairs ?? 0),
    lowerPairs: toNumber(row?.lowerPairs ?? 0),
    maxHigherDiffMinutes: toNumber(row?.maxHigherDiffMinutes ?? null),
    maxLowerDiffMinutes: toNumber(row?.maxLowerDiffMinutes ?? null),
    missingStoredPairs: toNumber(row?.missingStoredPairs ?? 0),
  };
}

/**
 * lifetime/summary 逐配對比對
 * FLOOR(SUM(daily.watchSeconds)/60) 改單支查詢共用 daily_totals
 * CTE（多次引用 PG 會 materialize，daily 全表只掃一次、兩表同
 * 快照）；FULL JOIN 一次算出缺列數，省 NOT EXISTS 第二次掃描。
 * 原三支重查詢平行跑改循序（本函式與 zero-watch 各自 withTimeout）。
 */
async function reconcileTables(): Promise<{
  lifetime: WatchTimeTableReconciliation;
  summary: WatchTimeTableReconciliation;
}> {
  const tol = RECONCILIATION_TOLERANCE_MINUTES;
  const rows = parseRawRows(
    "watch-time-reconciliation-tables",
    reconciliationCombinedRowSchema,
    await withQueryLabel("watch-time-reconciliation:tables", () =>
      prisma.$queryRaw(Prisma.sql`
    WITH daily_totals AS (
      SELECT "viewerId", "channelId",
             FLOOR(SUM("watchSeconds") / 60)::integer AS expected_minutes
      FROM viewer_channel_daily_stats
      GROUP BY "viewerId", "channelId"
    ),
    lifetime_compared AS (
      SELECT s."viewerId" AS stored_viewer,
             s."totalWatchTimeMinutes" - COALESCE(d.expected_minutes, 0) AS diff
      FROM viewer_channel_lifetime_stats s
      FULL JOIN daily_totals d
        ON d."viewerId" = s."viewerId" AND d."channelId" = s."channelId"
    ),
    summary_compared AS (
      SELECT s."viewerId" AS stored_viewer,
             s."totalWatchMin" - COALESCE(d.expected_minutes, 0) AS diff
      FROM viewer_channel_summary s
      FULL JOIN daily_totals d
        ON d."viewerId" = s."viewerId" AND d."channelId" = s."channelId"
    )
    SELECT
      (SELECT json_build_object(
        'totalPairs', COUNT(stored_viewer),
        'higherPairs', COUNT(*) FILTER (WHERE diff > ${tol}),
        'lowerPairs', COUNT(*) FILTER (WHERE diff < ${-tol}),
        'maxHigherDiffMinutes', MAX(diff) FILTER (WHERE diff > ${tol}),
        'maxLowerDiffMinutes', MAX(-diff) FILTER (WHERE diff < ${-tol}),
        'missingStoredPairs', COUNT(*) FILTER (WHERE stored_viewer IS NULL)
      ) FROM lifetime_compared) AS lifetime,
      (SELECT json_build_object(
        'totalPairs', COUNT(stored_viewer),
        'higherPairs', COUNT(*) FILTER (WHERE diff > ${tol}),
        'lowerPairs', COUNT(*) FILTER (WHERE diff < ${-tol}),
        'maxHigherDiffMinutes', MAX(diff) FILTER (WHERE diff > ${tol}),
        'maxLowerDiffMinutes', MAX(-diff) FILTER (WHERE diff < ${-tol}),
        'missingStoredPairs', COUNT(*) FILTER (WHERE stored_viewer IS NULL)
      ) FROM summary_compared) AS summary
  `)
    )
  );
  const row = rows[0];
  return {
    lifetime: toTableReconciliation("lifetime", row?.lifetime),
    summary: toTableReconciliation("summary", row?.summary),
  };
}

export class WatchTimeReconciliationJob {
  private isRunning = false;

  async run(now: Date = new Date()): Promise<WatchTimeReconciliationResult | null> {
    // 批次 job 走 job 連線池
    if (!isBackgroundDbContext()) {
      return runWithBackgroundDb(() => this.run(now));
    }
    if (this.isRunning) {
      logger.warn("Jobs", "Watch time reconciliation 正在執行中，跳過...");
      return null;
    }
    this.isRunning = true;
    try {
      // 已關閉日 = UTC 今天以前（daily 以 UTC 日切分）
      const todayUtcMidnight = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
      );
      // 三支查詢循序跑、各自 withTimeout（原平行搶連線池，
      // 且單一 timeout 涵蓋總和會誤殺合法慢查詢）。
      const { lifetime, summary } = await withTimeout(
        reconcileTables(),
        QUERY_TIMEOUT_MS,
        "watch-time reconciliation table query timed out"
      );
      const zeroRows = parseRawRows(
        "watch-time-reconciliation-zero-rows",
        z.object({ count: rawBigIntToNumber }),
        await withTimeout(
          // 只算「從未重算」的列。source='chat' 是 flush 建的 0 秒列；
          // 重算過的列 source='message'，即使合法算出 0 秒（關台後才留言）
          // 也不算漂移。另排除重算資格不符者（關閉 collectDailyWatchTime、
          // 暫停/匿名/未同意，資格口徑同 watch-time.service），其 0 秒列
          // 永遠不會被重算，計入會讓 hasDrift 永久為真、掩蓋佇列遺失。
          withQueryLabel("watch-time-reconciliation:zero-rows", () =>
            prisma.$queryRaw(Prisma.sql`
          SELECT COUNT(*) AS count
          FROM viewer_channel_daily_stats d
          JOIN viewers v ON v.id = d."viewerId"
          WHERE d.date < ${todayUtcMidnight}::date
            AND d."messageCount" > 0
            AND d."watchSeconds" = 0
            AND d.source = 'chat'
            AND v."collectionPaused" = false
            AND v."isAnonymized" = false
            AND v."consentedAt" IS NOT NULL AND COALESCE(v."consentVersion", 1) >= ${consentVersionThreshold()}
            AND NOT EXISTS (
              SELECT 1 FROM viewer_privacy_consents c
              WHERE c."viewerId" = v.id AND c."collectDailyWatchTime" = false
            )
        `)
          ),
          QUERY_TIMEOUT_MS,
          "watch-time reconciliation zero-watch query timed out"
        )
      );
      const zeroWatchClosedDays = toNumber(zeroRows[0]?.count ?? 0);
      const splitRows = parseRawRows(
        "watch-time-reconciliation-split-rows",
        z.object({ count: rawBigIntToNumber }),
        await withTimeout(
          withQueryLabel("watch-time-reconciliation:split-rows", () =>
            prisma.$queryRaw(Prisma.sql`
          SELECT COUNT(*) AS count
          FROM viewer_channel_daily_stats
          WHERE "watchSeconds" <> GREATEST("measuredWatchSeconds", "estimatedWatchSeconds")
        `)
          ),
          QUERY_TIMEOUT_MS,
          "watch-time reconciliation split-rows query timed out"
        )
      );
      const splitInconsistentRows = toNumber(splitRows[0]?.count ?? 0);
      const hasDrift =
        lifetime.higherPairs > 0 ||
        lifetime.lowerPairs > 0 ||
        summary.higherPairs > 0 ||
        summary.lowerPairs > 0 ||
        zeroWatchClosedDays > 0;
      const result: WatchTimeReconciliationResult = {
        lifetime,
        summary,
        zeroWatchClosedDays,
        splitInconsistentRows,
        hasDrift,
      };
      const describe = (r: WatchTimeTableReconciliation): string =>
        `${r.table} 共 ${r.totalPairs} 配對，偏高 ${r.higherPairs}（最大 ${r.maxHigherDiffMinutes} 分）、` +
        `偏低 ${r.lowerPairs}（最大 ${r.maxLowerDiffMinutes} 分）、缺列 ${r.missingStoredPairs}`;
      const message =
        `觀看時數對帳：${describe(lifetime)}；${describe(summary)}；` +
        `有訊息但從未重算的已關閉日 ${zeroWatchClosedDays} 筆，` +
        `拆欄不一致列 ${splitInconsistentRows} 筆`;
      if (hasDrift) {
        logger.warn("Jobs", `${message}（唯讀對帳，未修改資料）`);
      } else {
        logger.info("Jobs", `${message}（容忍 ${RECONCILIATION_TOLERANCE_MINUTES} 分內無漂移）`);
      }
      // drift 是資料發現不是 job 失敗（偏高不自癒，降級
      // 會永久 partial）；對帳跑完即 success，計數以 1 輪為單位。
      recordJobRun(JOB_STATUS_NAME, { succeeded: 1, failed: 0 });
      return result;
    } catch (error) {
      logger.error("Jobs", "Watch time reconciliation 失敗", error);
      recordJobRun(JOB_STATUS_NAME, { succeeded: 0, failed: 1, error });
      return null;
    } finally {
      this.isRunning = false;
    }
  }
}

export const watchTimeReconciliationJobInstance = new WatchTimeReconciliationJob();

// 工廠函式，import 時不啟動，由 jobs/index 分階段呼叫並收集 task 以便關機停止。
export function startWatchTimeReconciliationJob(): ScheduledTask {
  return cron.schedule(
    RECONCILIATION_CRON,
    async () => {
      await watchTimeReconciliationJobInstance.run();
    },
    { timezone: "Asia/Taipei" }
  );
}
