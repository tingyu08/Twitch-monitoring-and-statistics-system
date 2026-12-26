/**
 * viewer 摘要 raw SQL 剩餘分支的真 PostgreSQL 整合測試（第 6 輪審查 AEA，
 * rescore-2 #39；ADU 拆分後位置）。
 *
 * viewer-summary-privacy.pg.test.ts 已覆蓋重建 insert/update/delete 分流
 * 與來源聯集基本路徑；本檔補：persistSummaryRows 空 rows 的快照時間守衛、
 * insert/update/delete 超過分批大小（50/50/100）、無變化列不寫入、
 * applyLifetimeCounts 覆寫規則、refreshViewerChannelSummaryForChannels
 * 的 IS DISTINCT 條件更新（含 null 轉換、去重取最後、跨 viewer 同頻道）、
 * fetchSummaryRows 的 COALESCE/GREATEST fallback、
 * buildFollowedChannelsFromSource 的 active session 判 live 與排序、
 * syncSummaryStatsFromLifetime 無 lifetime 列時保留原值且無變化不寫入。
 * TEST_POSTGRES_URL 未設時整檔 skip（CI 已設 postgres:17）；本機 PGlite
 * 須 --runInBand，CI 為準。
 */

jest.mock("../../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../../test-helpers/pg-test-db").mockPrismaModule("summary_raw_pg")
);

import { prisma } from "../../../db/prisma";
import { Client } from "pg";

import { createPgTestDb, describePg, TEST_POSTGRES_URL } from "../../../../test-helpers/pg-test-db";
import { persistSummaryRows } from "../viewer-summary-persistence.repository";
import {
  buildFollowedChannelsFromSource,
  fetchSummaryRows,
} from "../viewer-summary-read.repository";
import {
  refreshViewerChannelSummaryForChannels,
  syncSummaryStatsFromLifetime,
} from "../viewer-summary-refresh.service";
import type { FollowedChannelResult } from "../viewer.types";

const pg = createPgTestDb("summary_raw_pg");

function dayKey(daysAgo: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

async function insertViewer(id: string): Promise<void> {
  await pg.exec(
    `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "updatedAt")
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [id, `twitch-${id}`, id]
  );
}

async function insertChannel(
  id: string,
  opts: {
    streamerId?: string;
    isLive?: boolean;
    viewerCount?: number | null;
    game?: string | null;
    source?: string;
  } = {}
): Promise<void> {
  await pg.exec(
    `INSERT INTO channels
       (id, "twitchChannelId", "channelName", "streamerId", "isLive", "currentViewerCount",
        "currentGameName", source, "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)`,
    [
      id,
      `twitch-${id}`,
      `login-${id}`,
      opts.streamerId ?? null,
      opts.isLive ?? false,
      opts.viewerCount ?? null,
      opts.game ?? null,
      opts.source ?? "platform",
    ]
  );
}

async function insertSummary(
  viewerId: string,
  channelId: string,
  opts: {
    displayName?: string;
    avatarUrl?: string;
    category?: string | null;
    isLive?: boolean;
    viewerCount?: number | null;
    totalWatchMin?: number;
    messageCount?: number;
    isExternal?: boolean;
    lastWatched?: string | null;
    streamStartedAt?: string | null;
    followedAt?: string | null;
    updatedAtSql?: string;
  } = {}
): Promise<void> {
  await pg.exec(
    `INSERT INTO viewer_channel_summary
       ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", category,
        "isLive", "viewerCount", "streamStartedAt", "lastWatched", "totalWatchMin",
        "messageCount", "isExternal", "followedAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamp, $10::timestamp, $11, $12,
             $13, $14::timestamp, ${opts.updatedAtSql ?? "CURRENT_TIMESTAMP"})`,
    [
      viewerId,
      channelId,
      `login-${channelId}`,
      opts.displayName ?? `Display-${channelId}`,
      opts.avatarUrl ?? "",
      opts.category ?? null,
      opts.isLive ?? false,
      opts.viewerCount ?? null,
      opts.streamStartedAt ?? null,
      opts.lastWatched ?? null,
      opts.totalWatchMin ?? 0,
      opts.messageCount ?? 0,
      opts.isExternal ?? false,
      opts.followedAt ?? null,
    ]
  );
}

function followedRow(channelId: string, overrides: Partial<FollowedChannelResult> = {}) {
  return {
    id: channelId,
    channelName: `login-${channelId}`,
    displayName: `Display-${channelId}`,
    avatarUrl: "",
    category: "Game",
    isLive: false,
    viewerCount: null,
    streamStartedAt: null,
    followedAt: null,
    tags: [],
    lastWatched: null,
    totalWatchMinutes: 10,
    messageCount: 99,
    isExternal: false,
    ...overrides,
  } satisfies FollowedChannelResult;
}

async function summaryCount(viewerId: string): Promise<number> {
  const rows = await pg.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM viewer_channel_summary WHERE "viewerId" = $1`,
    [viewerId]
  );
  return Number(rows[0].count);
}

async function summaryUpdatedAt(viewerId: string, channelId: string): Promise<string> {
  const rows = await pg.query<{ updatedAt: string }>(
    `SELECT to_char("updatedAt", 'YYYY-MM-DD HH24:MI:SS') AS "updatedAt"
       FROM viewer_channel_summary WHERE "viewerId" = $1 AND "channelId" = $2`,
    [viewerId, channelId]
  );
  return rows[0].updatedAt;
}

describePg("viewer 摘要 raw SQL 剩餘分支（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("persist 空 rows：只刪快照前舊列，快照後新列與他人列保留", async () => {
    const viewer = "viewer-sraw-empty";
    const other = "viewer-sraw-empty-other";
    await insertViewer(viewer);
    await insertViewer(other);
    await insertChannel("channel-sraw-empty-old");
    await insertChannel("channel-sraw-empty-new");
    await insertSummary(viewer, "channel-sraw-empty-old", {
      updatedAtSql: "CURRENT_TIMESTAMP - INTERVAL '1 day'",
    });
    await insertSummary(viewer, "channel-sraw-empty-new", {
      updatedAtSql: "CURRENT_TIMESTAMP + INTERVAL '1 day'",
    });
    await insertSummary(other, "channel-sraw-empty-old", {
      updatedAtSql: "CURRENT_TIMESTAMP - INTERVAL '1 day'",
    });

    await persistSummaryRows(viewer, [], new Date());

    expect(await summaryCount(viewer)).toBe(1);
    const kept = await pg.query<{ channelId: string }>(
      `SELECT "channelId" FROM viewer_channel_summary WHERE "viewerId" = $1`,
      [viewer]
    );
    expect(kept).toEqual([{ channelId: "channel-sraw-empty-new" }]);
    expect(await summaryCount(other)).toBe(1);
  });

  it("persist 分批 insert/update（55 列）與 lifetime 覆寫規則、無變化不寫入", async () => {
    const viewer = "viewer-sraw-chunk";
    await insertViewer(viewer);
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       SELECT 'channel-sraw-chunk-' || g, 'twitch-chunk-' || g, 'login-chunk-' || g,
              CURRENT_TIMESTAMP
         FROM generate_series(0, 54) AS g`
    );
    // 只有第 0 頻道有 lifetime：messageCount/totalWatchMin 以 lifetime 為準；
    // 其餘無 lifetime：messageCount 歸 0、totalWatchMin 保留 build 值
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalMessages", "updatedAt")
       VALUES ('lifetime-sraw-chunk-0', $1, 'channel-sraw-chunk-0', 33, 7, CURRENT_TIMESTAMP)`,
      [viewer]
    );

    // 他人同頻道哨兵列：分批 insert/update 拿掉 viewerId 會誤傷
    const otherViewer = "viewer-sraw-chunk-other";
    await insertViewer(otherViewer);
    await insertSummary(otherViewer, "channel-sraw-chunk-0", {
      displayName: "OtherSentinel",
      totalWatchMin: 777,
      messageCount: 888,
      updatedAtSql: "TIMESTAMP '2020-01-01 00:00:00'",
    });

    const rows = Array.from({ length: 55 }, (_, i) => followedRow(`channel-sraw-chunk-${i}`));
    // 第 1 列全欄位互異非 null，insert/update 欄位對應逐一驗
    rows[1] = followedRow("channel-sraw-chunk-1", {
      displayName: "FullFields",
      avatarUrl: "https://example.com/full.png",
      category: "FullGame",
      isLive: true,
      viewerCount: 123,
      streamStartedAt: `${dayKey(0)}T01:02:03.000Z`,
      lastWatched: `${dayKey(1)}T04:05:06.000Z`,
      followedAt: `${dayKey(9)}T07:08:09.000Z`,
      isExternal: true,
    });
    await persistSummaryRows(viewer, rows);
    const fullInserted = await pg.query<Record<string, unknown>>(
      `SELECT "channelName", "displayName", "avatarUrl", category, "isLive", "viewerCount",
              to_char("streamStartedAt", 'YYYY-MM-DD HH24:MI:SS') AS "streamStartedAt",
              to_char("lastWatched", 'YYYY-MM-DD HH24:MI:SS') AS "lastWatched",
              "totalWatchMin", "messageCount", "isExternal",
              to_char("followedAt", 'YYYY-MM-DD HH24:MI:SS') AS "followedAt"
         FROM viewer_channel_summary
        WHERE "viewerId" = $1 AND "channelId" = 'channel-sraw-chunk-1'`,
      [viewer]
    );
    expect(fullInserted).toEqual([
      {
        channelName: "login-channel-sraw-chunk-1",
        displayName: "FullFields",
        avatarUrl: "https://example.com/full.png",
        category: "FullGame",
        isLive: true,
        viewerCount: 123,
        streamStartedAt: `${dayKey(0)} 01:02:03`,
        lastWatched: `${dayKey(1)} 04:05:06`,
        totalWatchMin: 10,
        messageCount: 0,
        isExternal: true,
        followedAt: `${dayKey(9)} 07:08:09`,
      },
    ]);
    expect(await summaryCount(viewer)).toBe(55);
    const inserted = await pg.query<{
      channelId: string;
      totalWatchMin: number;
      messageCount: number;
    }>(
      `SELECT "channelId", "totalWatchMin", "messageCount" FROM viewer_channel_summary
        WHERE "viewerId" = $1 AND "channelId" IN ('channel-sraw-chunk-0', 'channel-sraw-chunk-1')
        ORDER BY "channelId"`,
      [viewer]
    );
    expect(inserted).toEqual([
      { channelId: "channel-sraw-chunk-0", totalWatchMin: 33, messageCount: 7 },
      { channelId: "channel-sraw-chunk-1", totalWatchMin: 10, messageCount: 0 },
    ]);

    // 全列改 displayName → update 分批（55 > 50）
    await persistSummaryRows(
      viewer,
      rows.map((row) => ({ ...row, displayName: `Renamed-${row.id}` }))
    );
    const renamed = await pg.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM viewer_channel_summary
        WHERE "viewerId" = $1 AND "displayName" LIKE 'Renamed-%'`,
      [viewer]
    );
    expect(Number(renamed[0].count)).toBe(55);
    // update 全欄位對應（只 displayName 變，其餘互異值須原樣寫回）
    const fullUpdated = await pg.query<Record<string, unknown>>(
      `SELECT "displayName", "avatarUrl", category, "isLive", "viewerCount",
              to_char("streamStartedAt", 'YYYY-MM-DD HH24:MI:SS') AS "streamStartedAt",
              to_char("lastWatched", 'YYYY-MM-DD HH24:MI:SS') AS "lastWatched",
              "isExternal", to_char("followedAt", 'YYYY-MM-DD HH24:MI:SS') AS "followedAt"
         FROM viewer_channel_summary
        WHERE "viewerId" = $1 AND "channelId" = 'channel-sraw-chunk-1'`,
      [viewer]
    );
    expect(fullUpdated).toEqual([
      {
        displayName: "Renamed-channel-sraw-chunk-1",
        avatarUrl: "https://example.com/full.png",
        category: "FullGame",
        isLive: true,
        viewerCount: 123,
        streamStartedAt: `${dayKey(0)} 01:02:03`,
        lastWatched: `${dayKey(1)} 04:05:06`,
        isExternal: true,
        followedAt: `${dayKey(9)} 07:08:09`,
      },
    ]);
    // 他人哨兵列未被分批 insert/update 誤傷
    const sentinel = await pg.query<Record<string, unknown>>(
      `SELECT "displayName", "totalWatchMin", "messageCount",
              to_char("updatedAt", 'YYYY-MM-DD HH24:MI:SS') AS "updatedAt"
         FROM viewer_channel_summary
        WHERE "viewerId" = $1 AND "channelId" = 'channel-sraw-chunk-0'`,
      [otherViewer]
    );
    expect(sentinel).toEqual([
      {
        displayName: "OtherSentinel",
        totalWatchMin: 777,
        messageCount: 888,
        updatedAt: "2020-01-01 00:00:00",
      },
    ]);

    // 無變化重跑：updatedAt 不動（hasSummaryRowChanges 分流不進 updates）
    await pg.exec(
      `UPDATE viewer_channel_summary
          SET "updatedAt" = TIMESTAMP '2020-01-01 00:00:00' WHERE "viewerId" = $1`,
      [viewer]
    );
    await persistSummaryRows(
      viewer,
      rows.map((row) => ({ ...row, displayName: `Renamed-${row.id}` }))
    );
    expect(await summaryUpdatedAt(viewer, "channel-sraw-chunk-0")).toBe("2020-01-01 00:00:00");
    expect(await summaryUpdatedAt(viewer, "channel-sraw-chunk-54")).toBe("2020-01-01 00:00:00");
    // 帶非 null 日期的列無變化重跑也不寫入（日期正規化比對）
    expect(await summaryUpdatedAt(viewer, "channel-sraw-chunk-1")).toBe("2020-01-01 00:00:00");
  });

  it("persist delete 分批（105 列刪 104）", async () => {
    const viewer = "viewer-sraw-delete";
    await insertViewer(viewer);
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "updatedAt")
       SELECT 'channel-sraw-del-' || g, 'twitch-del-' || g, 'login-del-' || g, CURRENT_TIMESTAMP
         FROM generate_series(0, 104) AS g`
    );
    await pg.exec(
      `INSERT INTO viewer_channel_summary
         ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", "isLive",
          "updatedAt")
       SELECT $1, 'channel-sraw-del-' || g, 'login-del-' || g, 'Del', '', false,
              CURRENT_TIMESTAMP - INTERVAL '1 day'
         FROM generate_series(0, 104) AS g`,
      [viewer]
    );

    // 他人在同批頻道的列：delete 拿掉 viewerId 會誤刪
    const otherViewer = "viewer-sraw-delete-other";
    await insertViewer(otherViewer);
    await insertSummary(otherViewer, "channel-sraw-del-1", { displayName: "OtherSentinel" });
    await insertSummary(otherViewer, "channel-sraw-del-104", { displayName: "OtherSentinel" });

    await persistSummaryRows(viewer, [followedRow("channel-sraw-del-0")], new Date());

    expect(await summaryCount(viewer)).toBe(1);
    expect(await summaryCount(otherViewer)).toBe(2);
  });

  it("refreshForChannels：跨 viewer 同步、IS DISTINCT 守衛、null 轉換、去重取最後", async () => {
    const viewerA = "viewer-sraw-chan-a";
    const viewerB = "viewer-sraw-chan-b";
    await insertViewer(viewerA);
    await insertViewer(viewerB);
    await insertChannel("channel-sraw-live");
    await insertChannel("channel-sraw-same");
    // A 只有 streamStartedAt 與快照不同（非 null → null）：IS DISTINCT
    // 換成普通 <> 時此列不會更新（isLive/viewerCount/category 皆已相同）
    await insertSummary(viewerA, "channel-sraw-live", {
      category: "",
      isLive: true,
      viewerCount: 0,
      streamStartedAt: `${dayKey(0)} 01:00:00`,
      updatedAtSql: "TIMESTAMP '2020-01-01 00:00:00'",
    });
    await insertSummary(viewerB, "channel-sraw-live", {
      category: null,
      isLive: false,
      viewerCount: null,
      updatedAtSql: "TIMESTAMP '2020-01-01 00:00:00'",
    });
    await insertSummary(viewerA, "channel-sraw-same", {
      category: "Game",
      isLive: true,
      viewerCount: 12,
      updatedAtSql: "TIMESTAMP '2020-01-01 00:00:00'",
    });

    await refreshViewerChannelSummaryForChannels([
      // 同頻道兩筆快照：去重取最後；A 的 streamStartedAt 非 null → null、
      // B 的 viewerCount/category null → 0/空字串都要寫（IS DISTINCT 語意）
      {
        channelId: "channel-sraw-live",
        isLive: true,
        viewerCount: 100,
        streamStartedAt: null,
        category: "NewGame",
      },
      {
        channelId: "channel-sraw-live",
        isLive: true,
        viewerCount: 0,
        streamStartedAt: null,
        category: "",
      },
      // 無變化快照：updatedAt 不可被空更新
      {
        channelId: "channel-sraw-same",
        isLive: true,
        viewerCount: 12,
        streamStartedAt: null,
        category: "Game",
      },
      // 不存在的頻道：0 列更新不報錯
      {
        channelId: "channel-sraw-missing",
        isLive: true,
        viewerCount: 1,
        streamStartedAt: null,
        category: "Game",
      },
    ]);

    const live = await pg.query<{
      viewerId: string;
      isLive: boolean;
      viewerCount: number | null;
      category: string | null;
    }>(
      `SELECT "viewerId", "isLive", "viewerCount", category FROM viewer_channel_summary
        WHERE "channelId" = 'channel-sraw-live' ORDER BY "viewerId"`
    );
    expect(live).toEqual([
      { viewerId: viewerA, isLive: true, viewerCount: 0, category: "" },
      { viewerId: viewerB, isLive: true, viewerCount: 0, category: "" },
    ]);
    expect(await summaryUpdatedAt(viewerA, "channel-sraw-live")).not.toBe("2020-01-01 00:00:00");
    expect(await summaryUpdatedAt(viewerA, "channel-sraw-same")).toBe("2020-01-01 00:00:00");
  });

  it("fetchSummaryRows：channel/streamer 優先、summary fallback、GREATEST 合併", async () => {
    const viewer = "viewer-sraw-fetch";
    await insertViewer(viewer);
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", "updatedAt")
       VALUES ('streamer-sraw', 'twitch-streamer-sraw', 'StreamerSraw',
               'https://example.com/s.png', CURRENT_TIMESTAMP)`
    );
    await insertChannel("channel-sraw-fetch-a", {
      streamerId: "streamer-sraw",
      isLive: true,
      viewerCount: 42,
      game: "LiveGame",
    });
    await insertChannel("channel-sraw-fetch-b");
    // A：summary 全是舊值，讀取應以 channel/streamer 為準；watch 取三者最大
    await insertSummary(viewer, "channel-sraw-fetch-a", {
      displayName: "StaleName",
      avatarUrl: "https://example.com/stale.png",
      category: "StaleGame",
      isLive: false,
      viewerCount: 1,
      totalWatchMin: 90,
      messageCount: 3,
      lastWatched: `${dayKey(5)} 12:00:00`,
      followedAt: `${dayKey(50)} 00:00:00`,
    });
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalMessages",
          "lastWatchedAt", "updatedAt")
       VALUES ('lifetime-sraw-fetch-a', $1, 'channel-sraw-fetch-a', 80, 9,
               $2::timestamp, CURRENT_TIMESTAMP)`,
      [viewer, `${dayKey(2)} 12:00:00`]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_daily_stats
         (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
       VALUES ('daily-sraw-fetch-a', $1, 'channel-sraw-fetch-a', $2::timestamp, 7260,
               'extension', CURRENT_TIMESTAMP)`,
      [viewer, `${dayKey(1)} 00:00:00`]
    );
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId", "followedAt")
       VALUES ('follow-sraw-fetch-a', $1, 'viewer', 'channel-sraw-fetch-a', $2::timestamp)`,
      [viewer, `${dayKey(40)} 00:00:00`]
    );
    // B：無 streamer/lifetime/daily/follow，displayName/avatar/isExternal
    // 以 summary fallback；但 category/viewerCount/streamStartedAt 走 CASE
    // 以 channel 為準（channel 已下播為 null，summary 舊值不可浮現）
    await insertSummary(viewer, "channel-sraw-fetch-b", {
      displayName: "OnlySummary",
      avatarUrl: "https://example.com/b.png",
      category: "StaleGameB",
      viewerCount: 99,
      streamStartedAt: `${dayKey(1)} 01:00:00`,
      totalWatchMin: 15,
      messageCount: 4,
      isExternal: true,
      followedAt: `${dayKey(20)} 00:00:00`,
    });
    // 他人追蹤第三頻道：follow_rows 拿掉 userId 會混入結果
    const otherViewer = "viewer-sraw-fetch-other";
    await insertViewer(otherViewer);
    await insertChannel("channel-sraw-fetch-c");
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId", "followedAt")
       VALUES ('follow-sraw-fetch-c', $1, 'viewer', 'channel-sraw-fetch-c', CURRENT_TIMESTAMP)`,
      [otherViewer]
    );

    const rows = await fetchSummaryRows(viewer);
    // 直接斷言列數：merged_channels 的 UNION 改 UNION ALL 會回重複列
    expect(rows).toHaveLength(2);
    const byChannel = new Map(rows.map((row) => [row.channelId, row]));
    expect([...byChannel.keys()].sort()).toEqual(["channel-sraw-fetch-a", "channel-sraw-fetch-b"]);
    const a = byChannel.get("channel-sraw-fetch-a")!;
    expect(a).toMatchObject({
      channelName: "login-channel-sraw-fetch-a",
      displayName: "StreamerSraw",
      avatarUrl: "https://example.com/s.png",
      category: "LiveGame",
      viewerCount: 42,
      // GREATEST(lifetime 80, daily 121, summary 90)
      totalWatchMin: 121,
      messageCount: 9,
    });
    expect(Boolean(a.isLive)).toBe(true);
    expect(new Date(a.lastWatched as string).toISOString().slice(0, 10)).toBe(dayKey(1));
    expect(new Date(a.followedAt as string).toISOString().slice(0, 10)).toBe(dayKey(40));
    const b = byChannel.get("channel-sraw-fetch-b")!;
    expect(b).toMatchObject({
      displayName: "OnlySummary",
      avatarUrl: "https://example.com/b.png",
      category: null,
      viewerCount: null,
      streamStartedAt: null,
      totalWatchMin: 15,
      messageCount: 4,
      isExternal: true,
    });
    expect(new Date(b.followedAt as string).toISOString().slice(0, 10)).toBe(dayKey(20));
  });

  it("buildFromSource：active session 判 live、daily FLOOR 與 lifetime 取大、排序", async () => {
    const viewer = "viewer-sraw-build";
    await insertViewer(viewer);
    await insertChannel("channel-sraw-build-a", { isLive: false });
    await insertChannel("channel-sraw-build-b", { isLive: false });
    await insertChannel("channel-sraw-build-c", { isLive: false });
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalMessages",
          "lastWatchedAt", "updatedAt")
       VALUES ('lifetime-sraw-build-a', $1, 'channel-sraw-build-a', 10, 2,
               $2::timestamp, CURRENT_TIMESTAMP),
              ('lifetime-sraw-build-b', $1, 'channel-sraw-build-b', 30, 5,
               $3::timestamp, CURRENT_TIMESTAMP)`,
      [viewer, `${dayKey(1)} 12:00:00`, `${dayKey(3)} 12:00:00`]
    );
    await pg.exec(
      `INSERT INTO viewer_channel_daily_stats
         (id, "viewerId", "channelId", date, "watchSeconds", source, "updatedAt")
       VALUES ('daily-sraw-build-a', $1, 'channel-sraw-build-a', $2::timestamp, 3720,
               'extension', CURRENT_TIMESTAMP)`,
      [viewer, `${dayKey(1)} 00:00:00`]
    );
    // A 有未結束 session（channel.isLive 尚未更新）→ live；B 只有已結束 session
    await pg.exec(
      `INSERT INTO stream_sessions (id, "channelId", "startedAt", "endedAt", "updatedAt")
       VALUES ('sess-sraw-build-a', 'channel-sraw-build-a', $1::timestamp, NULL,
               CURRENT_TIMESTAMP),
              ('sess-sraw-build-b', 'channel-sraw-build-b', $2::timestamp, $3::timestamp,
               CURRENT_TIMESTAMP)`,
      [`${dayKey(0)} 01:00:00`, `${dayKey(3)} 10:00:00`, `${dayKey(3)} 12:00:00`]
    );

    const rows = await buildFollowedChannelsFromSource(viewer);
    expect(rows.map((row) => row.id)).toEqual(["channel-sraw-build-a", "channel-sraw-build-b"]);
    expect(rows[0]).toMatchObject({ isLive: true, totalWatchMinutes: 62, messageCount: 2 });
    expect(rows[1]).toMatchObject({ isLive: false, totalWatchMinutes: 30, messageCount: 5 });
  });

  it("syncSummaryStatsFromLifetime：無 lifetime 保留原值、無變化不寫入", async () => {
    const viewer = "viewer-sraw-sync";
    await insertViewer(viewer);
    await insertChannel("channel-sraw-sync-a");
    await insertChannel("channel-sraw-sync-b");
    await insertChannel("channel-sraw-sync-c");
    await insertSummary(viewer, "channel-sraw-sync-a", {
      totalWatchMin: 50,
      messageCount: 6,
      updatedAtSql: "TIMESTAMP '2020-01-01 00:00:00'",
    });
    await insertSummary(viewer, "channel-sraw-sync-b", {
      totalWatchMin: 20,
      messageCount: 3,
      updatedAtSql: "TIMESTAMP '2020-01-01 00:00:00'",
    });
    await insertSummary(viewer, "channel-sraw-sync-c", {
      totalWatchMin: 1,
      messageCount: 1,
      updatedAtSql: "TIMESTAMP '2020-01-01 00:00:00'",
    });
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalMessages", "updatedAt")
       VALUES ('lifetime-sraw-sync-b', $1, 'channel-sraw-sync-b', 20, 3, CURRENT_TIMESTAMP),
              ('lifetime-sraw-sync-c', $1, 'channel-sraw-sync-c', 44, 8, CURRENT_TIMESTAMP)`,
      [viewer]
    );

    await syncSummaryStatsFromLifetime(viewer);

    const rows = await pg.query<{ channelId: string; totalWatchMin: number; messageCount: number }>(
      `SELECT "channelId", "totalWatchMin", "messageCount" FROM viewer_channel_summary
        WHERE "viewerId" = $1 ORDER BY "channelId"`,
      [viewer]
    );
    // C 是正對照：sync 吞錯時 A/B 的「沒變」也會綠，C 必須真的被更新
    expect(rows).toEqual([
      { channelId: "channel-sraw-sync-a", totalWatchMin: 50, messageCount: 6 },
      { channelId: "channel-sraw-sync-b", totalWatchMin: 20, messageCount: 3 },
      { channelId: "channel-sraw-sync-c", totalWatchMin: 44, messageCount: 8 },
    ]);
    expect(await summaryUpdatedAt(viewer, "channel-sraw-sync-a")).toBe("2020-01-01 00:00:00");
    expect(await summaryUpdatedAt(viewer, "channel-sraw-sync-b")).toBe("2020-01-01 00:00:00");
  });

  it("sync FOR SHARE 與清除 tx 的 viewers 列鎖互斥（雙連線，PGlite 跳過斷言）", async () => {
    const viewer = "viewer-sraw-share";
    await insertViewer(viewer);
    await insertChannel("channel-sraw-share");
    await insertSummary(viewer, "channel-sraw-share", { totalWatchMin: 10, messageCount: 1 });
    await pg.exec(
      `INSERT INTO viewer_channel_lifetime_stats
         (id, "viewerId", "channelId", "totalWatchTimeMinutes", "totalMessages", "updatedAt")
       VALUES ('lifetime-sraw-share', $1, 'channel-sraw-share', 10, 2, CURRENT_TIMESTAMP)`,
      [viewer]
    );

    const conn = new Client({ connectionString: TEST_POSTGRES_URL });
    const probe = new Client({ connectionString: TEST_POSTGRES_URL });
    await conn.connect();
    await probe.connect();
    await conn.query(`SET search_path TO "${pg.schema}"; SET TimeZone TO 'UTC'`);
    try {
      const connPid = (await conn.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const probePid = (await probe.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      if (connPid === probePid) {
        // PGlite 單一底層連線：鎖互斥驗不到（CI postgres:17 跑完整斷言）
        console.warn("sync FOR SHARE 互斥測試：單一 backend（PGlite），跳過鎖斷言");
        return;
      }
      // 模擬清除 tx：先 FOR UPDATE 鎖 viewers 列，再改 lifetime（未 commit）
      await conn.query("BEGIN");
      await conn.query(`SELECT id FROM viewers WHERE id = $1 FOR UPDATE`, [viewer]);
      await conn.query(
        `UPDATE viewer_channel_lifetime_stats SET "totalMessages" = 5 WHERE "viewerId" = $1`,
        [viewer]
      );

      const syncPromise = syncSummaryStatsFromLifetime(viewer);
      const settled = await Promise.race([
        syncPromise.then(
          () => "settled",
          () => "settled"
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 800)),
      ]);
      expect(settled).toBe("pending");

      await conn.query("COMMIT");
      await syncPromise;
      // sync 等清除 commit 後才讀 lifetime，寫入的是新值 5 不是舊值 2
      const rows = await pg.query<{ messageCount: number }>(
        `SELECT "messageCount" FROM viewer_channel_summary WHERE "viewerId" = $1`,
        [viewer]
      );
      expect(rows).toEqual([{ messageCount: 5 }]);
    } finally {
      await conn.query("ROLLBACK").catch(() => undefined);
      await conn.end();
      await probe.end();
    }
  });
});
