/**
 * 影片同步選頻道條件的真 PostgreSQL 整合測試。
 *
 * mock 測試只比對 where 物件，驗不到關聯條件（some 與 OR）轉成 SQL 後
 * 真的選對頻道。本檔走排程註冊的真碼，種下追蹤、觀看紀錄、刪帳三種
 * 條件的組合，核對哪些頻道會同步影片與剪輯。TEST_POSTGRES_URL 未設時
 * 整檔 skip。
 */

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn() },
}));
jest.mock("../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../test-helpers/pg-test-db") as typeof import("../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("sync_videos_pg");
});
jest.mock("../../services/twitch-video.service", () => ({
  twurpleVideoService: {
    syncVideos: jest.fn().mockResolvedValue(undefined),
    syncClips: jest.fn().mockResolvedValue(undefined),
    syncViewerVideos: jest.fn().mockResolvedValue(undefined),
    syncViewerClips: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// 不等隨機錯峰，也不讓測試機的 heap 用量觸發跳過批次
jest.mock("../../utils/cron-task", () => ({
  awaitCronJitter: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/memory-monitor", () => ({
  resolveHeapThresholdsMB: jest.fn(() => ({ warningMB: 999999, criticalMB: 999999 })),
}));

import cron from "node-cron";

import { prisma } from "../../db/prisma";
import { twurpleVideoService } from "../../services/twitch-video.service";
import { getJobStatusSnapshot } from "../../utils/job-status";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { startSyncVideosJob } from "../sync-videos.job";

const pg = createPgTestDb("sync_videos_pg");

const VIEWER_ID = "viewer-sync-videos-pg";

interface ChannelSeed {
  /** false = 刪帳頻道（streamerId 為 null） */
  hasStreamer?: boolean;
  followed?: boolean;
  watched?: boolean;
}

async function seedChannel(id: string, seed: ChannelSeed): Promise<void> {
  const streamerId = seed.hasStreamer === false ? null : `streamer-${id}`;
  if (streamerId) {
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ($1, $2, $3, now())`,
      [streamerId, `tw-${id}`, id]
    );
  }
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "streamerId", source, "updatedAt")
     VALUES ($1, $2, $3, $4, 'external', now())`,
    [id, `tw-${id}`, id, streamerId]
  );
  if (seed.followed) {
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId")
       VALUES ($1, $2, 'viewer', $3)`,
      [`follow-${id}`, VIEWER_ID, id]
    );
  }
  if (seed.watched) {
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "lastWatchedAt", "updatedAt")
       VALUES ($1, $2, $3, 60, now(), now())`,
      [`lifetime-${id}`, VIEWER_ID, id]
    );
  }
}

type ScheduleMock = jest.Mock<unknown, [expression: string, handler: () => Promise<void>]>;
type ChannelSyncMock = jest.Mock<Promise<void>, [channelId: string, twitchUserId: string]>;

async function runJob(): Promise<void> {
  startSyncVideosJob();
  const handler = (cron.schedule as unknown as ScheduleMock).mock.calls[0]?.[1];
  if (!handler) throw new Error("sync-videos 沒有註冊排程");
  await handler();
}

function syncedChannelIds(method: unknown): string[] {
  return (method as ChannelSyncMock).mock.calls.map(([channelId]) => channelId).sort();
}

describePg("影片同步選頻道（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "updatedAt") VALUES ($1, 'tw-viewer', now())`,
      [VIEWER_ID]
    );
  });

  afterAll(() => pg.teardown(prisma));

  it("有人追蹤或看過的頻道各同步一次，無人看與刪帳後無人追蹤的不同步", async () => {
    await seedChannel("followed", { followed: true });
    await seedChannel("followed-watched", { followed: true, watched: true });
    await seedChannel("unfollowed-watched", { watched: true });
    await seedChannel("forgotten", {});
    await seedChannel("deleted-followed", { hasStreamer: false, followed: true });
    await seedChannel("deleted-watched", { hasStreamer: false, watched: true });

    await runJob();

    const expected = ["deleted-followed", "followed", "followed-watched", "unfollowed-watched"];
    expect(syncedChannelIds(twurpleVideoService.syncViewerVideos)).toEqual(expected);
    expect(syncedChannelIds(twurpleVideoService.syncViewerClips)).toEqual(expected);
    expect(twurpleVideoService.syncViewerVideos).toHaveBeenCalledWith(
      "unfollowed-watched",
      "tw-unfollowed-watched"
    );
    // 成功才代表整輪沒有中途拋錯或跳過批次
    const status = getJobStatusSnapshot().find((job) => job.jobName === "sync-videos");
    expect(status).toMatchObject({ lastOutcome: "success", lastSucceeded: 4 });
  });
});
