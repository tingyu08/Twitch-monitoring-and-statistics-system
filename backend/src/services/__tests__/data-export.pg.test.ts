/**
 * exportJob 狀態轉移真 PostgreSQL 整合測試。
 *
 * mock 測試只鎖 prisma 參數全文；這支在 TEST_POSTGRES_URL 有
 * 設定時才執行（CI 已設 postgres service、本機可用 PGlite socket
 * --runInBand），用 test-helpers/pg-test-db 在獨立 schema 重放全部
 * migration 後，以真 PrismaClient 驗證 markExportJobEnqueueFailed /
 * markExportJobFileMissing 的五狀態矩陣：
 * - 兩支 mark 對 pending/processing/completed/failed/expired 只有來源
 *   狀態（processing / completed）那一列被改，其餘整表逐列不變
 *   （含同 viewer 同狀態的旁觀列，抓 where 漏 id 波及別列）；
 * - 兩支皆回 void 不外露 count：enqueue 以 logger.warn 次數作 count
 *   代理（count=0 才 warn），fileMissing 以整列不變證明 count=0
 *   （命中必改 status 與 errorMessage）；
 * - 刪列後呼叫 resolve 不 throw（刪帳並行刪列不再 P2025）；
 * - 並行終態不覆寫用「另一連線先持有列鎖寫入終態、mark 等鎖、
 *   持鎖者 commit 後 mark 重新評估 WHERE 更新 0 列」的確定性寫法，
 *   不用 Promise.all 競速（拿掉狀態條件時只有對方先 commit 才紅，
 *   PGlite 序列化下恆綠）。這同時驗 Prisma updateMany 真的送出單句
 *   條件式 UPDATE，mock 驗不到。PGlite 單一 backend 時持鎖案跳過
 *   鎖斷言（比照 viewer-summary-privacy.pg.test.ts 慣例），CI 真
 *   PostgreSQL 跑完整斷言。
 * 另驗頻道摘要與全時段統計匯出前的刷新真的把缺列與舊列補成現值
 * （mock 測試只驗得到有先呼叫刷新），以及贊助紀錄的頻道帳號。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("export_job_pg")
);

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { z } from "zod";

import { parseRawRows } from "../../db/raw-rows";
import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { logger } from "../../utils/logger";
import { dataExportService } from "../data-export.service";
import type { ExportEnqueueFailureReason } from "../data-export.service";

const pg = createPgTestDb("export_job_pg");

const VIEWER_A = "viewer-a";
const VIEWER_B = "viewer-b";

interface ExportJobRow {
  id: string;
  viewerId: string;
  status: string;
  downloadPath: string | null;
  expiresAt: Date | null;
  errorMessage: string | null;
  createdAt: Date;
}

async function snapshot(): Promise<ExportJobRow[]> {
  return pg.query<ExportJobRow>(
    `SELECT id, "viewerId", status, "downloadPath", "expiresAt", "errorMessage", "createdAt"
       FROM export_jobs ORDER BY id`
  );
}

/** 預期整表：只有 targetId 那列套用 patch，其餘逐列不變。 */
function withPatch(
  rows: ExportJobRow[],
  targetId: string,
  patch: Partial<ExportJobRow>
): ExportJobRow[] {
  return rows.map((row) => (row.id === targetId ? { ...row, ...patch } : row));
}

describePg("exportJob 狀態轉移（PostgreSQL）", () => {
  let warnSpy: jest.SpyInstance;

  beforeAll(() => pg.init());
  afterAll(() => pg.teardown(prisma));

  beforeEach(async () => {
    warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    await pg.exec(`DELETE FROM export_jobs`);
    await pg.exec(`DELETE FROM viewers`);
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "updatedAt")
       VALUES ($1, 'tw-a', NOW()), ($2, 'tw-b', NOW())`,
      [VIEWER_A, VIEWER_B]
    );
    // A 的五狀態各一列 + 同狀態旁觀列（processing/completed 各一，
    // 抓 where 漏 id）+ B 的 completed 一列（抓 fileMissing 漏 viewerId
    // 或 viewerId 傳反）。downloadPath/errorMessage 用產品碼會出現的
    // 形狀：processing 無 downloadPath、failed/expired 帶既有文案。
    await pg.exec(
      `INSERT INTO export_jobs
         (id, "viewerId", status, "downloadPath", "expiresAt", "errorMessage", "createdAt")
       VALUES
         ('job-pending', $1, 'pending', NULL,
          '2027-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z'),
         ('job-processing', $1, 'processing', NULL,
          '2027-01-01T00:00:00Z', NULL, '2026-12-01T00:01:00Z'),
         ('job-processing-bystander', $1, 'processing', NULL,
          '2027-01-01T00:00:00Z', NULL, '2026-12-01T00:02:00Z'),
         ('job-completed', $1, 'completed', '/exports/a.zip',
          '2027-01-01T00:00:00Z', NULL, '2026-12-01T00:03:00Z'),
         ('job-completed-bystander', $1, 'completed', '/exports/a2.zip',
          '2027-01-01T00:00:00Z', NULL, '2026-12-01T00:04:00Z'),
         ('job-failed', $1, 'failed', NULL,
          '2027-01-01T00:00:00Z', '匯出失敗，請稍後重新匯出', '2026-12-01T00:05:00Z'),
         ('job-expired', $1, 'expired', NULL,
          '2027-01-01T00:00:00Z', '資料已清除，請重新匯出', '2026-12-01T00:06:00Z'),
         ('job-completed-b', $2, 'completed', '/exports/b.zip',
          '2027-01-01T00:00:00Z', NULL, '2026-12-01T00:07:00Z')`,
      [VIEWER_A, VIEWER_B]
    );
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  describe("markExportJobEnqueueFailed 五狀態矩陣", () => {
    const cases: Array<{
      status: string;
      reason: ExportEnqueueFailureReason;
      patch: Partial<ExportJobRow> | null;
    }> = [
      { status: "pending", reason: "queue-full", patch: null },
      {
        status: "processing",
        reason: "queue-full",
        patch: { status: "failed", errorMessage: "匯出系統繁忙，請稍後重新匯出" },
      },
      {
        status: "processing",
        reason: "enqueue-error",
        patch: { status: "failed", errorMessage: "匯出任務未能啟動，請稍後重新匯出" },
      },
      { status: "completed", reason: "queue-full", patch: null },
      { status: "failed", reason: "queue-full", patch: null },
      { status: "expired", reason: "queue-full", patch: null },
    ];

    it.each(cases)(
      "$status 列（reason=$reason）：只有 processing 被標 failed，其餘整表不變",
      async ({ status, reason, patch }) => {
        const targetId = `job-${status}`;
        const before = await snapshot();

        await dataExportService.markExportJobEnqueueFailed({ jobId: targetId, reason });

        expect(await snapshot()).toEqual(patch ? withPatch(before, targetId, patch) : before);
        // warn 是 count 的代理：命中 1 列不 warn、count=0 warn 一次
        expect(warnSpy).toHaveBeenCalledTimes(patch ? 0 : 1);
      }
    );

    it("列已刪除（刪帳並行）：resolve 不 throw、整表不變、warn 一次", async () => {
      await pg.exec(`DELETE FROM export_jobs WHERE id = 'job-processing'`);
      const before = await snapshot();

      await expect(
        dataExportService.markExportJobEnqueueFailed({
          jobId: "job-processing",
          reason: "queue-full",
        })
      ).resolves.toBeUndefined();

      expect(await snapshot()).toEqual(before);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("markExportJobFileMissing 五狀態矩陣", () => {
    const cases: Array<{ status: string; patch: Partial<ExportJobRow> | null }> = [
      { status: "pending", patch: null },
      { status: "processing", patch: null },
      {
        status: "completed",
        patch: {
          status: "expired",
          downloadPath: null,
          errorMessage: "匯出檔案已遺失，請重新匯出",
        },
      },
      { status: "failed", patch: null },
      { status: "expired", patch: null },
    ];

    it.each(cases)(
      "$status 列：只有 completed 被標 expired，其餘整表不變",
      async ({ status, patch }) => {
        const targetId = `job-${status}`;
        const before = await snapshot();

        await dataExportService.markExportJobFileMissing({
          jobId: targetId,
          viewerId: VIEWER_A,
        });

        expect(await snapshot()).toEqual(patch ? withPatch(before, targetId, patch) : before);
      }
    );

    it("viewerId 不符：completed 列不被標 expired、整表不變", async () => {
      const before = await snapshot();

      await dataExportService.markExportJobFileMissing({
        jobId: "job-completed",
        viewerId: VIEWER_B,
      });

      expect(await snapshot()).toEqual(before);
    });

    it("列已刪除（刪帳並行）：resolve 不 throw、整表不變", async () => {
      await pg.exec(`DELETE FROM export_jobs WHERE id = 'job-completed'`);
      const before = await snapshot();

      await expect(
        dataExportService.markExportJobFileMissing({
          jobId: "job-completed",
          viewerId: VIEWER_A,
        })
      ).resolves.toBeUndefined();

      expect(await snapshot()).toEqual(before);
    });
  });

  // 心跳只寫每日與全時段統計、不補摘要列：首次觀看當天新頻道沒有
  // 摘要列，早已在清單上的頻道則是觀看欄位還停在 0 與空值
  describe("頻道摘要匯出", () => {
    it("缺摘要列與觀看欄位過期的頻道都帶出與全時段統計相同的觀看紀錄", async () => {
      await pg.exec(`DELETE FROM channels`);
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
         VALUES ('ch-new', 'tw-ch-new', 'first_day', NOW()),
                ('ch-listed', 'tw-ch-listed', 'already_listed', NOW())`
      );
      await pg.exec(
        `INSERT INTO viewer_channel_lifetime_stats
           (id, "viewerId", "channelId", "totalWatchTimeMinutes", "lastWatchedAt", "updatedAt")
         VALUES ('life-new', $1, 'ch-new', 42, '2026-12-01 10:00:00', NOW()),
                ('life-listed', $1, 'ch-listed', 7, '2026-12-01 11:00:00', NOW())`,
        [VIEWER_A]
      );
      await pg.exec(
        `INSERT INTO viewer_channel_summary
           ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
            "totalWatchMin", "updatedAt")
         VALUES ($1, 'ch-listed', 'already_listed', 'already_listed', '', false,
                 0, '2026-11-30 00:00:00')`,
        [VIEWER_A]
      );
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-summary-pg-"));
      try {
        await fs.promises.mkdir(path.join(exportDir, "json"));
        await dataExportService["generateChannelSummariesJson"](exportDir, VIEWER_A);

        const rows = JSON.parse(
          await fs.promises.readFile(path.join(exportDir, "json", "channel-summaries.json"), "utf8")
        ) as Array<Record<string, unknown>>;
        expect(rows).toEqual([
          expect.objectContaining({
            channelName: "already_listed",
            totalWatchMin: 7,
            lastWatched: "2026-12-01T11:00:00.000Z",
          }),
          expect.objectContaining({
            channelName: "first_day",
            totalWatchMin: 42,
            lastWatched: "2026-12-01T10:00:00.000Z",
          }),
        ]);
        // 刷新失敗會退回匯出現值並 warn，沒有 warn 才代表真的刷新過
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await fs.promises.rm(exportDir, { recursive: true, force: true });
      }
    });
  });

  // 心跳寫入後的列形狀：總時數是現值，場次數、平均與天數停在上次彙總
  describe("全時段統計匯出", () => {
    it("平均與活躍天數跟總時數同步，不停在上次彙總", async () => {
      await pg.exec(`DELETE FROM channels`);
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
         VALUES ('ch-outdated', 'tw-ch-outdated', 'outdated', NOW())`
      );
      await pg.exec(
        `INSERT INTO viewer_channel_daily_stats
           (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
         VALUES ('daily-1', $1, 'ch-outdated', '2026-11-30', 3600, 'extension', NOW()),
                ('daily-2', $1, 'ch-outdated', '2026-12-01', 10800, 'extension', NOW())`,
        [VIEWER_A]
      );
      await pg.exec(
        `INSERT INTO viewer_channel_lifetime_stats
           (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalSessions",
            "avgSessionMinutes", "trackingDays", "longestStreakDays", "mostActiveMonth",
            "mostActiveMonthCount", "updatedAt")
         VALUES ('life-outdated', $1, 'ch-outdated', 240, 1, 5, 1, 1, '2026-11', 1, NOW())`,
        [VIEWER_A]
      );
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-life-pg-"));
      try {
        await fs.promises.mkdir(path.join(exportDir, "json"));
        await dataExportService["generateLifetimeStatsJson"](exportDir, VIEWER_A);

        const rows = JSON.parse(
          await fs.promises.readFile(path.join(exportDir, "json", "lifetime-stats.json"), "utf8")
        ) as Array<Record<string, unknown>>;
        expect(rows).toEqual([
          expect.objectContaining({
            channelName: "outdated",
            totalWatchTimeMinutes: 240,
            totalSessions: 2,
            avgSessionMinutes: 120,
            trackingDays: 2,
            longestStreakDays: 2,
          }),
        ]);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await fs.promises.rm(exportDir, { recursive: true, force: true });
      }
    });
  });

  // mock 測試驗不到關聯真的接得到頻道列
  describe("贊助紀錄匯出", () => {
    it("頻道名是 Twitch 帳號，不是實況主的顯示名稱", async () => {
      await pg.exec(`DELETE FROM channels`);
      await pg.exec(
        `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
         VALUES ('streamer-cheer', 'tw-streamer-cheer', '示範頻道', NOW())`
      );
      await pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", "streamerId", "updatedAt")
         VALUES ('ch-cheer', 'tw-streamer-cheer', 'demo_login', 'streamer-cheer', NOW())`
      );
      await prisma.cheerEvent.create({
        data: {
          streamerId: "streamer-cheer",
          twitchUserId: "tw-a",
          userName: "viewer_a",
          bits: 100,
          isAnonymous: false,
          cheeredAt: new Date("2026-12-01T12:00:00.000Z"),
        },
      });
      const exportDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "export-cheer-pg-"));
      try {
        await fs.promises.mkdir(path.join(exportDir, "json"));
        await dataExportService["generateCheerEventsJson"](exportDir, "tw-a");

        const rows = JSON.parse(
          await fs.promises.readFile(path.join(exportDir, "json", "cheer-events.json"), "utf8")
        ) as Array<Record<string, unknown>>;
        expect(rows).toEqual([expect.objectContaining({ channelName: "demo_login", bits: 100 })]);
      } finally {
        await fs.promises.rm(exportDir, { recursive: true, force: true });
      }
    });
  });

  describe("並行終態不覆寫（持鎖者先寫終態、mark 等鎖）", () => {
    async function waitUntilBlocked(): Promise<void> {
      const deadline = Date.now() + 5000;
      for (;;) {
        // pg_locks 即時反映等鎖狀態；不用 pg_stat_activity（同一交易
        // 內回傳快取的舊資料）。持鎖者就是 pg helper 這條連線。
        const rows = await pg.query<{ one: number }>(
          `SELECT 1 AS one FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`
        );
        if (rows.length > 0) return;
        if (Date.now() > deadline) {
          throw new Error("mark 未在 5 秒內進入等鎖狀態");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    /**
     * 持鎖者（pg helper 連線）在交易內把目標列寫成終態但不 commit，
     * mark 必須等列鎖；commit 後 mark 重新評估 WHERE 應更新 0 列，
     * 最終整表等於「只套用持鎖者 patch」。回傳 false 表示單一
     * backend（PGlite）跳過鎖斷言。
     */
    async function runHeldLock(input: {
      targetId: string;
      holderPatch: Partial<ExportJobRow>;
      holderSql: string;
      mark: () => Promise<void>;
    }): Promise<boolean> {
      const holderPid = (await pg.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`))[0]!.pid;
      const prismaPid = parseRawRows(
        "export-job-backend-pid",
        z.object({ pid: z.number() }),
        await prisma.$queryRaw`SELECT pg_backend_pid() AS pid`
      )[0]!.pid;
      if (holderPid === prismaPid) {
        // PGlite 單一底層連線：鎖互斥驗不到（CI postgres:17 會跑完整斷言）
        console.warn("exportJob 持鎖測試：單一 backend（PGlite），跳過鎖斷言");
        return false;
      }

      const before = await snapshot();
      await pg.exec("BEGIN");
      let pending: Promise<void> | undefined;
      try {
        await pg.exec(input.holderSql, [input.targetId]);
        pending = input.mark();
        pending.catch(() => undefined);
        await waitUntilBlocked();
        await pg.exec("COMMIT");
        await pending;
      } finally {
        await pg.exec("ROLLBACK").catch(() => undefined);
        await pending?.catch(() => undefined);
      }

      expect(await snapshot()).toEqual(withPatch(before, input.targetId, input.holderPatch));
      return true;
    }

    it("enqueue 等鎖期間 worker 已 completed：不覆寫 completed、不動 downloadPath", async () => {
      const ran = await runHeldLock({
        targetId: "job-processing",
        holderPatch: { status: "completed", downloadPath: "/exports/a.zip" },
        holderSql: `UPDATE export_jobs
                       SET status = 'completed', "downloadPath" = '/exports/a.zip'
                     WHERE id = $1`,
        mark: () =>
          dataExportService.markExportJobEnqueueFailed({
            jobId: "job-processing",
            reason: "queue-full",
          }),
      });
      if (ran) {
        // 等鎖後更新 0 列，warn 一次（count=0 代理）
        expect(warnSpy).toHaveBeenCalledTimes(1);
      }
    });

    it("fileMissing 等鎖期間已 expired：不覆寫既有 errorMessage", async () => {
      await runHeldLock({
        targetId: "job-completed",
        holderPatch: {
          status: "expired",
          downloadPath: null,
          errorMessage: "資料已清除，請重新匯出",
        },
        holderSql: `UPDATE export_jobs
                       SET status = 'expired', "downloadPath" = NULL,
                           "errorMessage" = '資料已清除，請重新匯出'
                     WHERE id = $1`,
        mark: () =>
          dataExportService.markExportJobFileMissing({
            jobId: "job-completed",
            viewerId: VIEWER_A,
          }),
      });
    });
  });
});
