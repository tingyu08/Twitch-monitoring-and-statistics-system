/**
 * 匯出檔只含本人資料。
 *
 * 每張表的夾具都放本人與他人的列，prisma mock 依查詢實際帶的 where 篩列：
 * 任一支查詢的擁有者條件被刪掉或帶錯人，對應清單就會多出他人的列而變紅。
 * 走完整的 generateExport，帶給各檔的 viewerId、twitchUserId 也一起驗到。
 */
jest.mock("../../db/prisma", () => ({ prisma: {} }));

// 刷新與彙總本體另有測試；這裡只看各表的查詢條件
jest.mock("../viewer-summary-refresh.service", () => ({
  refreshViewerChannelSummaryForViewer: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../lifetime-stats-aggregator.service", () => ({
  lifetimeStatsAggregator: {
    // 回 null 就匯出原列，讓清單只反映查詢撈到誰的列
    aggregateStatsWithChannel: jest.fn().mockResolvedValue(null),
  },
}));

import * as fs from "fs";
import * as path from "path";

import { renderRawSql, scopedTable } from "../../../test-helpers/owner-scope";
import type { FixtureRow } from "../../../test-helpers/owner-scope";
import { spyOnPrivate } from "../../../test-helpers/private-access";
import { prisma } from "../../db/prisma";
import { DataExportService } from "../data-export.service";

const VIEWER = "viewer-own";
const OTHER_VIEWER = "viewer-others";
const TWITCH_USER = "twitch-own";
const OTHER_TWITCH_USER = "twitch-others";
const STREAMER = "streamer-own";
const OTHER_STREAMER = "streamer-others";

const at = new Date("2026-02-20T00:00:00.000Z");
const later = new Date("2026-02-21T00:00:00.000Z");
// 觀眾側統計的兩人看同一個頻道，只剩擁有者條件分得開
const shared = { channelId: "ch-shared", channel: { channelName: "shared" } };

const queryRaw = jest.fn<Promise<FixtureRow[]>, unknown[]>();

const tables = {
  viewer: scopedTable([
    { id: OTHER_VIEWER, twitchUserId: OTHER_TWITCH_USER, privacyConsent: null },
    { id: VIEWER, twitchUserId: TWITCH_USER, privacyConsent: null },
  ]),
  streamer: scopedTable([
    { id: OTHER_STREAMER, twitchUserId: OTHER_TWITCH_USER },
    { id: STREAMER, twitchUserId: TWITCH_USER },
  ]),
  privacyAuditLog: scopedTable([
    { viewerId: VIEWER, ipAddress: "203.0.113.10" },
    { viewerId: OTHER_VIEWER, ipAddress: "203.0.113.99" },
  ]),
  userFollow: scopedTable([
    { userId: VIEWER, userType: "viewer", channel: { channelName: "own-as-viewer" } },
    { userId: STREAMER, userType: "streamer", channel: { channelName: "own-as-streamer" } },
    { userId: OTHER_VIEWER, userType: "viewer", channel: { channelName: "others-as-viewer" } },
    {
      userId: OTHER_STREAMER,
      userType: "streamer",
      channel: { channelName: "others-as-streamer" },
    },
  ]),
  cheerEvent: scopedTable([
    { twitchUserId: TWITCH_USER, bits: 100 },
    { twitchUserId: OTHER_TWITCH_USER, bits: 999 },
  ]),
  viewerChannelLifetimeStats: scopedTable([
    { ...shared, viewerId: VIEWER, totalMessages: 5 },
    { ...shared, viewerId: OTHER_VIEWER, totalMessages: 999 },
  ]),
  viewerChannelDailyStat: scopedTable([
    { ...shared, id: "daily-1", viewerId: VIEWER, date: at, watchSeconds: 60 },
    { ...shared, id: "daily-2", viewerId: OTHER_VIEWER, date: at, watchSeconds: 999 },
  ]),
  // 他人的列排在後一天：第二頁的游標條件少了擁有者時才撈得到
  viewerChannelMessageDailyAgg: scopedTable([
    { ...shared, viewerId: VIEWER, date: at, totalMessages: 5 },
    { ...shared, viewerId: OTHER_VIEWER, date: later, totalMessages: 999 },
  ]),
  viewerChannelMessage: scopedTable([
    { ...shared, id: "msg-1", viewerId: VIEWER, timestamp: at, bitsAmount: 100 },
    { ...shared, id: "msg-2", viewerId: OTHER_VIEWER, timestamp: at, bitsAmount: 999 },
  ]),
  extensionHeartbeatDedup: scopedTable([
    { ...shared, id: "hb-1", viewerId: VIEWER, heartbeatTimestamp: at, durationSeconds: 60 },
    {
      ...shared,
      id: "hb-2",
      viewerId: OTHER_VIEWER,
      heartbeatTimestamp: at,
      durationSeconds: 999,
    },
  ]),
  viewerDashboardLayout: scopedTable([
    { ...shared, viewerId: VIEWER, layout: "own" },
    { ...shared, viewerId: OTHER_VIEWER, layout: "others" },
  ]),
  viewerChannelSummary: scopedTable([
    { viewerId: VIEWER, totalWatchMin: 10 },
    { viewerId: OTHER_VIEWER, totalWatchMin: 999 },
  ]),
  deletionRequest: scopedTable([]),
  exportJob: scopedTable([
    { viewerId: VIEWER, id: "job-own" },
    { viewerId: OTHER_VIEWER, id: "job-others" },
  ]),
  dataRetentionLog: scopedTable([
    { viewerId: VIEWER, reason: "own" },
    { viewerId: OTHER_VIEWER, reason: "others" },
  ]),
  viewerMessageClearMarker: scopedTable([
    { viewerId: VIEWER, channelId: "ch-own" },
    { viewerId: OTHER_VIEWER, channelId: "ch-others" },
  ]),
  twitchToken: scopedTable([
    { viewerId: VIEWER, streamerId: null, scopes: "own-as-viewer" },
    { viewerId: null, streamerId: STREAMER, scopes: "own-as-streamer" },
    { viewerId: OTHER_VIEWER, streamerId: null, scopes: "others-as-viewer" },
    { viewerId: null, streamerId: OTHER_STREAMER, scopes: "others-as-streamer" },
  ]),
  channel: scopedTable([
    { id: "ch-own", streamerId: STREAMER, channelName: "own" },
    { id: "ch-others", streamerId: OTHER_STREAMER, channelName: "others" },
  ]),
  streamerSettingTemplate: scopedTable([
    { streamerId: STREAMER, templateName: "own" },
    { streamerId: OTHER_STREAMER, templateName: "others" },
  ]),
  subscriptionSnapshot: scopedTable([
    { streamerId: STREAMER, totalSubscribers: 5 },
    { streamerId: OTHER_STREAMER, totalSubscribers: 999 },
  ]),
  video: scopedTable([
    { streamerId: STREAMER, title: "own" },
    { streamerId: OTHER_STREAMER, title: "others" },
  ]),
  clip: scopedTable([
    { streamerId: STREAMER, creatorId: OTHER_TWITCH_USER, title: "own-channel" },
    { streamerId: OTHER_STREAMER, creatorId: TWITCH_USER, title: "created-by-own" },
    { streamerId: OTHER_STREAMER, creatorId: OTHER_TWITCH_USER, title: "others" },
  ]),
  cheerDailyAgg: scopedTable([
    { streamerId: STREAMER, date: "2026-02-20", totalBits: 100 },
    { streamerId: OTHER_STREAMER, date: "2026-02-20", totalBits: 999 },
  ]),
  streamSession: scopedTable([
    { id: "session-1", channelId: "ch-own", startedAt: at, title: "own" },
    { id: "session-2", channelId: "ch-others", startedAt: at, title: "others" },
  ]),
  $queryRaw: queryRaw,
};

/** 匯出清單、用來分辨是誰的列的欄位、本人應有的值。物件型檔案以「檔名 > 區塊」表示 */
const OWNED_LISTS: Array<[source: string, field: string, own: unknown[]]> = [
  ["privacy-audit-log.json", "ipAddress", ["203.0.113.10"]],
  ["follows.json", "channelName", ["own-as-viewer", "own-as-streamer"]],
  ["cheer-events.json", "bits", [100]],
  ["lifetime-stats.json", "totalMessages", [5]],
  ["watch-time-stats.json", "watchSeconds", [60]],
  ["message-stats.json", "totalMessages", [5]],
  ["message-events.json", "bitsAmount", [100]],
  ["extension-heartbeats.json", "durationSeconds", [60]],
  ["dashboard-layouts.json", "layout", ["own"]],
  ["channel-summaries.json", "totalWatchMin", [10]],
  ["stream-sessions.json", "title", ["own"]],
  ["account-records.json > exportJobs", "id", ["job-own"]],
  ["account-records.json > dataRetentionLogs", "reason", ["own"]],
  ["account-records.json > messageClearMarkers", "channelName", ["own"]],
  ["account-records.json > twitchAuthorizations", "scopes", ["own-as-viewer", "own-as-streamer"]],
  ["streamer.json > channels", "channelName", ["own"]],
  ["streamer.json > settingTemplates", "templateName", ["own"]],
  ["streamer.json > subscriptionSnapshots", "totalSubscribers", [5]],
  ["streamer.json > videos", "title", ["own"]],
  ["streamer.json > clips", "title", ["own-channel"]],
  ["streamer.json > clipsCreatedByMe", "title", ["created-by-own"]],
  ["streamer.json > cheerDailyAggs", "totalBits", [100]],
];

describe("匯出檔只含本人資料", () => {
  const exportedLists = new Map<string, FixtureRow[]>();

  function collect(source: string, value: unknown): void {
    if (Array.isArray(value)) exportedLists.set(source, value as FixtureRow[]);
  }

  beforeAll(async () => {
    Object.assign(prisma, tables);
    queryRaw.mockResolvedValue([{ createdAt: at, rotatedAt: at, expiresAt: at }]);
    const service = new DataExportService();
    // 打包前讀回產出的 JSON；generateExport 結束就會清掉暫存目錄
    spyOnPrivate<DataExportService["createZipArchive"]>(
      service,
      "createZipArchive"
    ).mockImplementation(async (exportDir) => {
      const jsonDir = path.join(exportDir, "json");
      for (const file of await fs.promises.readdir(jsonDir)) {
        const text = await fs.promises.readFile(path.join(jsonDir, file), "utf8");
        const content = JSON.parse(text) as FixtureRow | FixtureRow[];
        collect(file, content);
        for (const [section, value] of Object.entries(content)) {
          collect(`${file} > ${section}`, value);
        }
      }
    });

    await service["generateExport"](VIEWER, "job-owner-scope");
  });

  it.each(OWNED_LISTS)("%s 沒有他人的列", (source, field, own) => {
    expect(exportedLists.get(source)?.map((row) => row[field])).toEqual(own);
  });

  it("登入工作階段的 raw SQL 只查本人", () => {
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(renderRawSql(queryRaw.mock.calls[0]!)).toContain(
      `FROM "refresh_token_families" WHERE "viewerId" = '${VIEWER}' ORDER BY`
    );
  });

  // 新增匯出清單卻沒在上表補一列時變紅，否則新查詢的擁有者條件又沒有測試
  it("每份匯出清單都列在檢查表內", () => {
    const checked = OWNED_LISTS.map(([source]) => source);
    expect([...exportedLists.keys()].sort()).toEqual(
      [...checked, "account-records.json > loginSessions"].sort()
    );
  });
});
