/**
 * Heartbeat dedup 清理 SQL 的真 PostgreSQL 整合測試
 * （第 6 輪審查 VZ / rescore TEST-4）。
 *
 * 單元測試 mock 掉 prisma，驗證不到 DELETE 本身（欄位、邊界、分批）；
 * 這支在 TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres service），
 * 用 test-helpers/pg-test-db 在獨立 schema 重放 migrations 建表。
 * batch 用 env 縮到 2，5 筆過期應分 3 批刪完——最終資料證明不了分批，
 * 所以 write guard 用 passthrough spy 計數呼叫次數。
 * run() 會吞錯，只看「保留」斷言在 SQL 壞掉時也會綠，必須同時斷言
 * logger.error 未被呼叫。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("hb_dedup_cleanup_pg")
);

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("../../utils/logger", () => ({ logger: mockLogger }));

// 真 write guard（gap 由 env 關閉）+ spy 計數分批呼叫
jest.mock("../../utils/job-write-guard", () => {
  const actual = jest.requireActual("../../utils/job-write-guard");
  return {
    runWithWriteGuard: jest.fn((key: string, op: () => Promise<unknown>, options?: unknown) =>
      actual.runWithWriteGuard(key, op, options)
    ),
  };
});

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";

const pg = createPgTestDb("hb_dedup_cleanup_pg");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type CleanupJobModule = typeof import("../cleanup-extension-heartbeat-dedup.job");
let jobModule: CleanupJobModule;
let runWithWriteGuardMock: jest.Mock;

async function seedDedup(
  id: string,
  createdAtMs: number,
  heartbeatTimestampMs: number = createdAtMs
): Promise<void> {
  await pg.exec(
    `INSERT INTO extension_heartbeat_dedups
       (id, "dedupKey", "viewerId", "channelId", "heartbeatTimestamp",
        "durationSeconds", "createdAt")
     VALUES ($1, $2, 'viewer-1', 'channel-1', $3::timestamp, 30, $4::timestamp)`,
    [
      id,
      `key-${id}`,
      new Date(heartbeatTimestampMs).toISOString(),
      new Date(createdAtMs).toISOString(),
    ]
  );
}

async function remainingIds(): Promise<string[]> {
  const rows = await pg.query<{ id: string }>(
    `SELECT id FROM extension_heartbeat_dedups ORDER BY id`
  );
  return rows.map((row) => row.id);
}

describePg("CleanupExtensionHeartbeatDedupJob（PostgreSQL）", () => {
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    // env 常數在模組載入時讀，必須在 import job / write guard 之前設好
    process.env.HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE = "2";
    process.env.HEARTBEAT_DEDUP_RETENTION_DAYS = "14";
    process.env.JOB_BULK_DELETE_WRITE_GAP_MS = "0";
    await pg.init();
    jobModule = await import("../cleanup-extension-heartbeat-dedup.job");
    runWithWriteGuardMock = (await import("../../utils/job-write-guard"))
      .runWithWriteGuard as jest.Mock;
  });

  afterAll(async () => {
    process.env = { ...savedEnv };
    await pg.teardown(prisma);
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await pg.exec(`DELETE FROM extension_heartbeat_dedups`);
    await pg.exec(`DELETE FROM viewers WHERE id = 'viewer-1'`);
    await pg.exec(`DELETE FROM channels WHERE id = 'channel-1'`);
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "updatedAt")
       VALUES ('viewer-1', 'twitch-viewer-1', 'viewer-1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ('channel-1', 'twitch-channel-1', 'channel-1', CURRENT_TIMESTAMP)`
    );
  });

  it("只刪 createdAt 超過保留天數的列，分批刪完且邊界正確", async () => {
    const now = Date.now();
    // 過期 5 筆（batch=2 → 3 批）：15 天前 4 筆 + 剛過邊界 1 筆
    for (let i = 1; i <= 4; i++) await seedDedup(`old-${i}`, now - 15 * DAY_MS);
    await seedDedup("boundary-old", now - 14 * DAY_MS - HOUR_MS);
    // 保留 3 筆：邊界內 1 筆、近期 1 筆、heartbeat 很舊但 createdAt 新 1 筆
    // （鎖住判斷欄位是 createdAt 不是 heartbeatTimestamp）
    await seedDedup("boundary-keep", now - 14 * DAY_MS + HOUR_MS);
    await seedDedup("recent", now - DAY_MS);
    await seedDedup("old-heartbeat-new-created", now - HOUR_MS, now - 30 * DAY_MS);

    await jobModule.cleanupExtensionHeartbeatDedupJobInstance.run();

    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(await remainingIds()).toEqual(["boundary-keep", "old-heartbeat-new-created", "recent"]);
    expect(runWithWriteGuardMock).toHaveBeenCalledTimes(3);
    expect(mockLogger.info).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("刪除 5 筆（保留 14 天）")
    );

    // 再跑一次：沒有過期列，只多一批空刪，資料不變
    await jobModule.cleanupExtensionHeartbeatDedupJobInstance.run();
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(await remainingIds()).toEqual(["boundary-keep", "old-heartbeat-new-created", "recent"]);
    expect(runWithWriteGuardMock).toHaveBeenCalledTimes(4);
  });
});
