/**
 * 刪帳頻道匿名化的真 PostgreSQL 整合測試。
 *
 * 驗證：無追蹤的刪帳頻道識別欄位全清（頻道列、場次、摘要、
 * 觀眾側影片/剪輯），活躍追蹤者保留公開頻道，失聯追蹤者
 * （無 active token 且逾 90 天未更新）釋放後匿名化，非刪帳
 * 頻道不動，第二次執行收斂為 0。
 */

jest.mock("../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../test-helpers/pg-test-db") as typeof import("../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("anon_pg");
});
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(undefined) },
}));

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { anonymizeDeletedChannels } from "../retention-cleanup.service";

const pg = createPgTestDb("anon_pg");

async function seedDeletedChannel(id: string, login: string, isMonitored: boolean): Promise<void> {
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl", source, "isMonitored", "currentTitle", "updatedAt")
     VALUES ($1, $2, $3, $4, 'external', $5, $6, now())`,
    [id, `tw-${id}`, login, `https://twitch.tv/${login}`, isMonitored, `${login} live`]
  );
}

describePg("anonymizeDeletedChannels (real PostgreSQL)", () => {
  const saved = process.env.ACCOUNT_DELETION_ANONYMIZE_CHANNELS;

  beforeAll(() => pg.init());
  afterAll(async () => {
    if (saved === undefined) delete process.env.ACCOUNT_DELETION_ANONYMIZE_CHANNELS;
    else process.env.ACCOUNT_DELETION_ANONYMIZE_CHANNELS = saved;
    await pg.teardown(prisma);
  });

  it("無追蹤匿名化、活躍追蹤保留、失聯釋放、非刪帳不動、第二次收斂", async () => {
    // 無追蹤刪帳頻道（有場次/影片/剪輯/摘要參照）
    await seedDeletedChannel("gone-1", "goneone", false);
    await pg.exec(
      `INSERT INTO stream_sessions (id, "channelId", "twitchStreamId", title, "startedAt", "endedAt", "updatedAt")
       VALUES ('ss-gone', 'gone-1', 'eventsub_tw-gone-1_123', 'goneone stream', now(), now(), now())`
    );
    await pg.exec(
      `INSERT INTO viewer_channel_videos (id, "twitchVideoId", "channelId", title, url, "viewCount", duration, "publishedAt")
       VALUES ('vcv-gone', 'vid-gone', 'gone-1', 'goneone vod', 'https://twitch.tv/videos/1', 1, '1h', now())`
    );
    await pg.exec(
      `INSERT INTO viewer_channel_clips (id, "twitchClipId", "channelId", title, url, "viewCount", duration, "createdAt", "creatorName")
       VALUES ('vcc-gone', 'clip-gone', 'gone-1', 'goneone clip', 'https://clips.twitch.tv/1', 1, 30, now(), 'goneone')`
    );
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ('viewer-a', 'tw-viewer-a', 'Viewer A', now()),
              ('viewer-stale', 'tw-viewer-stale', 'Stale', now() - interval '91 days'),
              ('viewer-logged-out', 'tw-viewer-logged-out', 'LoggedOut', now()),
              ('viewer-token-only', 'tw-viewer-token-only', 'TokenOnly', now() - interval '91 days')`
    );
    await pg.exec(
      `INSERT INTO viewer_channel_summary ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive", "updatedAt")
       VALUES ('viewer-a', 'gone-1', 'goneone', 'Gone One', 'https://example.com/a.png', false, now())`
    );

    // 活躍追蹤者（有 active token、近期更新）追蹤的刪帳頻道：保留
    await seedDeletedChannel("kept-1", "keptone", true);
    await pg.exec(
      `INSERT INTO twitch_tokens (id, "ownerType", "viewerId", "accessToken", status, "updatedAt")
       VALUES ('tok-a', 'viewer', 'viewer-a', 'x', 'active', now()),
              ('tok-token-only', 'viewer', 'viewer-token-only', 'x', 'active', now())`
    );
    // 失聯追蹤者（91 天未更新、無 token）追蹤的刪帳頻道：釋放後匿名化
    await seedDeletedChannel("stale-1", "staleone", true);
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId")
       VALUES ('follow-kept', 'viewer-a', 'viewer', 'kept-1'),
              ('follow-stale', 'viewer-stale', 'viewer', 'stale-1')`
    );

    // 只缺一個存活訊號不算失聯：剛登出（近期更新、無 token）與
    // 久未更新但 token 仍 active 的追蹤者，頻道都保留
    await seedDeletedChannel("kept-2", "kepttwo", true);
    await seedDeletedChannel("kept-3", "keptthree", true);
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId")
       VALUES ('follow-logged-out', 'viewer-logged-out', 'viewer', 'kept-2'),
              ('follow-token-only', 'viewer-token-only', 'viewer', 'kept-3')`
    );

    // 非刪帳頻道（platform）：連同場次、影片、剪輯、摘要都不動
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", source, "isMonitored", "updatedAt")
       VALUES ('plat-1', 'tw-plat-1', 'platone', 'platform', false, now())`
    );
    await pg.exec(
      `INSERT INTO stream_sessions (id, "channelId", "twitchStreamId", title, "startedAt", "endedAt", "updatedAt")
       VALUES ('ss-plat', 'plat-1', 'eventsub_tw-plat-1_456', 'platone stream', now(), now(), now())`
    );
    await pg.exec(
      `INSERT INTO viewer_channel_videos (id, "twitchVideoId", "channelId", title, url, "viewCount", duration, "publishedAt")
       VALUES ('vcv-plat', 'vid-plat', 'plat-1', 'platone vod', 'https://twitch.tv/videos/2', 1, '1h', now())`
    );
    await pg.exec(
      `INSERT INTO viewer_channel_clips (id, "twitchClipId", "channelId", title, url, "viewCount", duration, "createdAt", "creatorName")
       VALUES ('vcc-plat', 'clip-plat', 'plat-1', 'platone clip', 'https://clips.twitch.tv/2', 1, 30, now(), 'platone')`
    );
    await pg.exec(
      `INSERT INTO viewer_channel_summary ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive", "updatedAt")
       VALUES ('viewer-a', 'plat-1', 'platone', 'Plat One', 'https://example.com/p.png', false, now())`
    );

    process.env.ACCOUNT_DELETION_ANONYMIZE_CHANNELS = "true";
    expect(await anonymizeDeletedChannels()).toBe(2);

    const channels = await pg.query<{
      id: string;
      twitchChannelId: string;
      channelName: string;
      channelUrl: string | null;
      currentTitle: string | null;
      isMonitored: boolean;
    }>(
      `SELECT id, "twitchChannelId", "channelName", "channelUrl", "currentTitle", "isMonitored"
       FROM channels ORDER BY id`
    );
    const byId = new Map(channels.map((row) => [row.id, row]));
    expect(byId.get("gone-1")).toMatchObject({
      twitchChannelId: "DELETED_CHANNEL_gone-1",
      channelName: "已刪除頻道",
      channelUrl: null,
      currentTitle: null,
      isMonitored: false,
    });
    expect(byId.get("stale-1")).toMatchObject({
      twitchChannelId: "DELETED_CHANNEL_stale-1",
      channelName: "已刪除頻道",
      isMonitored: false,
    });
    expect(byId.get("kept-1")).toMatchObject({
      twitchChannelId: "tw-kept-1",
      channelName: "keptone",
      isMonitored: true,
    });
    expect(byId.get("kept-2")).toMatchObject({ channelName: "kepttwo", isMonitored: true });
    expect(byId.get("kept-3")).toMatchObject({ channelName: "keptthree", isMonitored: true });
    expect(byId.get("plat-1")).toMatchObject({ channelName: "platone" });

    // 清掉的場次標題補不回來，只能清被匿名化的頻道
    const sessions = await pg.query<{
      id: string;
      title: string | null;
      twitchStreamId: string | null;
    }>(`SELECT id, title, "twitchStreamId" FROM stream_sessions ORDER BY id`);
    expect(sessions).toEqual([
      { id: "ss-gone", title: null, twitchStreamId: null },
      { id: "ss-plat", title: "platone stream", twitchStreamId: "eventsub_tw-plat-1_456" },
    ]);

    // 影片、剪輯與摘要名同樣只動被匿名化的頻道
    const videos = await pg.query<{ id: string }>(`SELECT id FROM viewer_channel_videos`);
    const clips = await pg.query<{ id: string }>(`SELECT id FROM viewer_channel_clips`);
    expect(videos).toEqual([{ id: "vcv-plat" }]);
    expect(clips).toEqual([{ id: "vcc-plat" }]);

    const summaries = await pg.query<{
      channelId: string;
      channelName: string;
      displayName: string;
      avatarUrl: string;
    }>(
      `SELECT "channelId", "channelName", "displayName", "avatarUrl"
       FROM viewer_channel_summary ORDER BY "channelId"`
    );
    expect(summaries).toEqual([
      {
        channelId: "gone-1",
        channelName: "已刪除頻道",
        displayName: "已刪除頻道",
        avatarUrl: "",
      },
      {
        channelId: "plat-1",
        channelName: "platone",
        displayName: "Plat One",
        avatarUrl: "https://example.com/p.png",
      },
    ]);

    const follows = await pg.query<{ id: string }>(`SELECT id FROM user_follows ORDER BY id`);
    expect(follows.map((row) => row.id)).toEqual([
      "follow-kept",
      "follow-logged-out",
      "follow-token-only",
    ]);

    // 第二次執行收斂：不再處理任何頻道
    expect(await anonymizeDeletedChannels()).toBe(0);
  });

  it("env 設 false 時不處理", async () => {
    await seedDeletedChannel("gone-2", "gonetwo", false);
    process.env.ACCOUNT_DELETION_ANONYMIZE_CHANNELS = "false";
    expect(await anonymizeDeletedChannels()).toBe(0);
    const rows = await pg.query<{ channelName: string }>(
      `SELECT "channelName" FROM channels WHERE id = 'gone-2'`
    );
    expect(rows[0]?.channelName).toBe("gonetwo");
  });
});
