/**
 * 外部頻道停用與恢復監控的真 PostgreSQL 整合測試。
 *
 * mock 測試只比對 where 物件，驗不到關聯條件（none/some）轉成 SQL 後
 * 真的選對頻道。本檔走 execute 真碼（沒有任何 token，追蹤同步階段
 * 為空），種下追蹤、觀看紀錄、刪帳三種條件的組合，核對哪些頻道留在
 * 監控、哪些停用。TEST_POSTGRES_URL 未設時整檔 skip。
 */

jest.mock("../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../test-helpers/pg-test-db") as typeof import("../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("follow_job_pg");
});
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../utils/esm-import", () => ({
  importPLimit: jest.fn(async () => ({
    default: () => (fn: () => Promise<unknown>) => fn(),
  })),
}));
jest.mock("../../services/twitch-helix.service", () => ({ twurpleHelixService: {} }));
jest.mock("../../services/twurple-eventsub.service", () => ({
  twurpleEventSubService: { reconcileSubscriptions: jest.fn().mockResolvedValue(undefined) },
}));

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { SyncUserFollowsJob } from "../sync-user-follows.job";

const pg = createPgTestDb("follow_job_pg");

const VIEWER_ID = "viewer-follow-job-pg";

interface ChannelSeed {
  isMonitored: boolean;
  /** false = 刪帳頻道（streamerId 為 null） */
  hasStreamer?: boolean;
  followed?: boolean;
  watched?: boolean;
}

/** 每個頻道都種成直播中：停用與恢復都要重設直播快取，留在監控的不可動 */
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
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "streamerId", source,
                           "isMonitored", "isLive", "currentViewerCount", "updatedAt")
     VALUES ($1, $2, $3, $4, 'external', $5, true, 42, now())`,
    [id, `tw-${id}`, id, streamerId, seed.isMonitored]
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

describePg("外部頻道停用與恢復監控（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "updatedAt") VALUES ($1, 'tw-viewer', now())`,
      [VIEWER_ID]
    );
  });

  afterAll(() => pg.teardown(prisma));

  it("觀眾清單上的頻道都留在監控，清單外與刪帳頻道停用；重跑結果不變", async () => {
    await seedChannel("on-followed", { isMonitored: true, followed: true });
    await seedChannel("on-unfollowed-watched", { isMonitored: true, watched: true });
    await seedChannel("on-forgotten", { isMonitored: true });
    await seedChannel("on-deleted-watched", {
      isMonitored: true,
      hasStreamer: false,
      watched: true,
    });
    await seedChannel("off-watched", { isMonitored: false, watched: true });
    await seedChannel("off-forgotten", { isMonitored: false });
    await seedChannel("off-deleted-watched", {
      isMonitored: false,
      hasStreamer: false,
      watched: true,
    });

    const job = new SyncUserFollowsJob();
    const first = await job.execute();
    const second = await job.execute();

    // usersFailed 為 0 才代表整輪沒有中途拋錯
    expect(first).toMatchObject({ usersFailed: 0, channelsDeactivated: 2 });
    expect(second).toMatchObject({ usersFailed: 0, channelsDeactivated: 0 });
    const channels = await pg.query<{ id: string; isMonitored: boolean; isLive: boolean }>(
      `SELECT id, "isMonitored", "isLive" FROM channels`
    );
    expect(Object.fromEntries(channels.map(({ id, ...state }) => [id, state]))).toEqual({
      "on-followed": { isMonitored: true, isLive: true },
      "on-unfollowed-watched": { isMonitored: true, isLive: true },
      "on-forgotten": { isMonitored: false, isLive: false },
      "on-deleted-watched": { isMonitored: false, isLive: false },
      "off-watched": { isMonitored: true, isLive: false },
      // 本來就停用、也不該恢復的頻道完全不動
      "off-forgotten": { isMonitored: false, isLive: true },
      "off-deleted-watched": { isMonitored: false, isLive: true },
    });
  });
});
