/**
 * 影片同步 raw upsert 的真 PostgreSQL 整合測試（第 6 輪審查 ADV，rescore-2 #39）。
 *
 * 單元測試 mock 掉 prisma，四條 INSERT ... ON CONFLICT DO UPDATE 的 SET
 * 清單（哪些欄位更新、哪些不動）寫錯或漏欄都驗不到。這支在
 * TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres:17 service），
 * 在獨立 schema 重放 migrations 建表，走 TwurpleVideoService 私有
 * batchUpsert* 真碼路徑（cast 存取，比照 ADO 私有方法先例），含
 * lockFollowOwnerEligible 資格鎖擋匿名 streamer。本機可用 PGlite
 * socket server 驗證（--runInBand；單底層連線，鎖互斥驗不到，
 * 最終以 CI postgres:17 為準）。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("video_sync_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { TwurpleVideoService } from "../twitch-video.service";

const pg = createPgTestDb("video_sync_pg");

const STREAMER_ID = "streamer-video-pg";
const OTHER_STREAMER_ID = "streamer-video-other-pg";
const ANON_STREAMER_ID = "streamer-video-anon-pg";
const CHANNEL_ID = "channel-video-pg";
const OTHER_CHANNEL_ID = "channel-video-other-pg";
const PAST = new Date("2026-01-01T00:00:00.000Z");

interface VideoUpsertAccess {
  batchUpsertVideos: (streamerId: string, videos: Array<Record<string, unknown>>) => Promise<void>;
  batchUpsertClips: (streamerId: string, clips: Array<Record<string, unknown>>) => Promise<void>;
  batchUpsertViewerVideos: (
    channelId: string,
    videos: Array<Record<string, unknown>>
  ) => Promise<void>;
  batchUpsertViewerClips: (
    channelId: string,
    clips: Array<Record<string, unknown>>
  ) => Promise<void>;
}

const svc = new TwurpleVideoService() as unknown as VideoUpsertAccess;

function videoRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "tw-video-1",
    title: "old title",
    description: "old desc",
    url: "https://example.invalid/v/old",
    thumbnailUrl: "https://example.invalid/thumb-old.jpg",
    viewCount: 10,
    duration: "1h0m0s",
    language: "zh",
    type: "archive",
    createdAt: new Date("2026-02-01T00:00:00.000Z"),
    publishedAt: new Date("2026-02-01T01:00:00.000Z"),
    ...overrides,
  };
}

describePg("TwurpleVideoService raw upsert（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ($1, 'twitch-video-pg', 'VideoPg', CURRENT_TIMESTAMP),
              ($2, 'twitch-video-other-pg', 'VideoOtherPg', CURRENT_TIMESTAMP),
              ($3, 'DELETED_USER_videoanon', 'Deleted', CURRENT_TIMESTAMP)`,
      [STREAMER_ID, OTHER_STREAMER_ID, ANON_STREAMER_ID]
    );
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       VALUES ($1, 'twitch-chan-video-pg', 'videopg', CURRENT_TIMESTAMP),
              ($2, 'twitch-chan-video-other-pg', 'videootherpg', CURRENT_TIMESTAMP)`,
      [CHANNEL_ID, OTHER_CHANNEL_ID]
    );
  });

  afterAll(() => pg.teardown(prisma));

  beforeEach(async () => {
    await pg.exec(`TRUNCATE TABLE videos, clips, viewer_channel_videos, viewer_channel_clips`);
  });

  it("videos conflict：SET 清單內欄位更新、清單外（language/type/createdAt/streamerId）不動", async () => {
    await svc.batchUpsertVideos(STREAMER_ID, [
      videoRow(),
      videoRow({ id: "tw-video-2", title: "second" }),
    ]);
    await pg.exec(`UPDATE videos SET "scrapedAt" = $1::timestamp`, [PAST.toISOString()]);

    // 第二次同步以另一 streamer 身分送同 twitchVideoId：streamerId 不在
    // SET 清單，列不可被搬走；language/type/createdAt 同理不動
    await svc.batchUpsertVideos(OTHER_STREAMER_ID, [
      videoRow({
        title: "new title",
        description: null,
        url: "https://example.invalid/v/new",
        thumbnailUrl: null,
        viewCount: 99,
        duration: "2h30m0s",
        language: "en",
        type: "highlight",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
        publishedAt: new Date("2026-03-01T01:00:00.000Z"),
      }),
    ]);

    const rows = await pg.query<Record<string, unknown>>(
      `SELECT "twitchVideoId", "streamerId", title, description, url, "thumbnailUrl",
              "viewCount", duration, language, type,
              to_char("createdAt", 'YYYY-MM-DD') AS "createdDay",
              to_char("publishedAt", 'YYYY-MM-DD') AS "publishedDay",
              "scrapedAt" > $1::timestamp AS "scrapedAdvanced"
       FROM videos ORDER BY "twitchVideoId"`,
      [PAST.toISOString()]
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      twitchVideoId: "tw-video-1",
      streamerId: STREAMER_ID,
      title: "new title",
      description: null,
      url: "https://example.invalid/v/new",
      thumbnailUrl: null,
      viewCount: 99,
      duration: "2h30m0s",
      language: "zh",
      type: "archive",
      createdDay: "2026-02-01",
      publishedDay: "2026-03-01",
      scrapedAdvanced: true,
    });
    expect(rows[1]).toMatchObject({ twitchVideoId: "tw-video-2", title: "second" });
  });

  it("videos/clips：匿名 streamer 被資格鎖擋下、零寫入", async () => {
    await svc.batchUpsertVideos(ANON_STREAMER_ID, [videoRow()]);
    await svc.batchUpsertClips(ANON_STREAMER_ID, [
      {
        id: "tw-clip-anon",
        creatorId: null,
        creatorName: null,
        videoId: null,
        gameId: null,
        title: "anon clip",
        url: "https://example.invalid/c/anon",
        embedUrl: null,
        thumbnailUrl: null,
        viewCount: 1,
        duration: 10,
        createdAt: PAST,
      },
    ]);
    const counts = await pg.query<{ videos: string; clips: string }>(
      `SELECT (SELECT COUNT(*) FROM videos)::text AS videos,
              (SELECT COUNT(*) FROM clips)::text AS clips`
    );
    expect(counts[0]).toEqual({ videos: "0", clips: "0" });
  });

  it("clips conflict：只更新 title/viewCount/thumbnailUrl/scrapedAt，其餘不動", async () => {
    const clip = {
      id: "tw-clip-1",
      creatorId: "creator-1",
      creatorName: "CreatorOne",
      videoId: "tw-video-1",
      gameId: "game-1",
      title: "old clip",
      url: "https://example.invalid/c/old",
      embedUrl: "https://example.invalid/embed/old",
      thumbnailUrl: "https://example.invalid/ct-old.jpg",
      viewCount: 5,
      duration: 30.5,
      createdAt: new Date("2026-02-02T00:00:00.000Z"),
    };
    await svc.batchUpsertClips(STREAMER_ID, [clip]);
    await pg.exec(`UPDATE clips SET "scrapedAt" = $1::timestamp`, [PAST.toISOString()]);

    await svc.batchUpsertClips(OTHER_STREAMER_ID, [
      {
        ...clip,
        creatorId: "creator-2",
        creatorName: "CreatorTwo",
        videoId: "tw-video-9",
        gameId: "game-9",
        title: "new clip",
        url: "https://example.invalid/c/new",
        embedUrl: "https://example.invalid/embed/new",
        thumbnailUrl: null,
        viewCount: 500,
        duration: 99,
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);

    const rows = await pg.query<Record<string, unknown>>(
      `SELECT "streamerId", "creatorId", "creatorName", "videoId", "gameId", title, url,
              "embedUrl", "thumbnailUrl", "viewCount", duration,
              to_char("createdAt", 'YYYY-MM-DD') AS "createdDay",
              "scrapedAt" > $1::timestamp AS "scrapedAdvanced"
       FROM clips`,
      [PAST.toISOString()]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      streamerId: STREAMER_ID,
      creatorId: "creator-1",
      creatorName: "CreatorOne",
      videoId: "tw-video-1",
      gameId: "game-1",
      title: "new clip",
      url: "https://example.invalid/c/old",
      embedUrl: "https://example.invalid/embed/old",
      thumbnailUrl: null,
      viewCount: 500,
      duration: 30.5,
      createdDay: "2026-02-02",
      scrapedAdvanced: true,
    });
  });

  it("viewer videos conflict：channelId 可搬移、全欄位更新（與 streamer 版不同）", async () => {
    const v = {
      twitchVideoId: "tw-vvideo-1",
      title: "old",
      url: "https://example.invalid/vv/old",
      thumbnailUrl: "https://example.invalid/vvt-old.jpg",
      viewCount: 3,
      duration: "0h10m0s",
      publishedAt: new Date("2026-02-03T00:00:00.000Z"),
    };
    await svc.batchUpsertViewerVideos(CHANNEL_ID, [v]);
    await pg.exec(`UPDATE viewer_channel_videos SET "syncedAt" = $1::timestamp`, [
      PAST.toISOString(),
    ]);
    await svc.batchUpsertViewerVideos(OTHER_CHANNEL_ID, [
      {
        ...v,
        title: "new",
        url: "https://example.invalid/vv/new",
        thumbnailUrl: "https://example.invalid/vvt-new.jpg",
        viewCount: 77,
        duration: "0h20m0s",
        publishedAt: new Date("2026-03-03T00:00:00.000Z"),
      },
    ]);

    const rows = await pg.query<Record<string, unknown>>(
      `SELECT "channelId", title, url, "thumbnailUrl", "viewCount", duration,
              to_char("publishedAt", 'YYYY-MM-DD') AS "publishedDay",
              "syncedAt" > $1::timestamp AS "syncedAdvanced"
       FROM viewer_channel_videos`,
      [PAST.toISOString()]
    );
    expect(rows).toEqual([
      {
        channelId: OTHER_CHANNEL_ID,
        title: "new",
        url: "https://example.invalid/vv/new",
        thumbnailUrl: "https://example.invalid/vvt-new.jpg",
        viewCount: 77,
        duration: "0h20m0s",
        publishedDay: "2026-03-03",
        syncedAdvanced: true,
      },
    ]);
  });

  it("viewer clips conflict：channelId/creatorName/createdAt 一併更新", async () => {
    const c = {
      twitchClipId: "tw-vclip-1",
      creatorName: "OldCreator",
      title: "old",
      url: "https://example.invalid/vc/old",
      thumbnailUrl: "https://example.invalid/vct-old.jpg",
      viewCount: 2,
      duration: 12.5,
      createdAt: new Date("2026-02-04T00:00:00.000Z"),
    };
    await svc.batchUpsertViewerClips(CHANNEL_ID, [c]);
    await pg.exec(`UPDATE viewer_channel_clips SET "syncedAt" = $1::timestamp`, [
      PAST.toISOString(),
    ]);
    await svc.batchUpsertViewerClips(OTHER_CHANNEL_ID, [
      {
        ...c,
        creatorName: null,
        title: "new",
        url: "https://example.invalid/vc/new",
        thumbnailUrl: null,
        viewCount: 88,
        duration: 45,
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
    ]);

    const rows = await pg.query<Record<string, unknown>>(
      `SELECT "channelId", "creatorName", title, url, "thumbnailUrl", "viewCount", duration,
              to_char("createdAt", 'YYYY-MM-DD') AS "createdDay",
              "syncedAt" > $1::timestamp AS "syncedAdvanced"
       FROM viewer_channel_clips`,
      [PAST.toISOString()]
    );
    expect(rows).toEqual([
      {
        channelId: OTHER_CHANNEL_ID,
        creatorName: null,
        title: "new",
        url: "https://example.invalid/vc/new",
        thumbnailUrl: null,
        viewCount: 88,
        duration: 45,
        createdDay: "2026-03-04",
        syncedAdvanced: true,
      },
    ]);
  });
});
