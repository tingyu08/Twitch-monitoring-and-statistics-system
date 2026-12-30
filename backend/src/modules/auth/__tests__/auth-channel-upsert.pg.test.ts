/**
 * 登入頻道 upsert CASE 的真 PostgreSQL 整合測試。
 *
 * 單元測試 mock 掉 prisma，upsertChannelWithCompensation 的 raw
 * INSERT ... ON CONFLICT DO UPDATE CASE（停用→啟用時重設直播快取、
 * 監控中保留快取）THEN/ELSE 寫反都驗不到。這支在 TEST_POSTGRES_URL
 * 有設定時才執行（CI 已設 postgres:17 service），在獨立 schema 重放
 * migrations 建表，走 handleStreamerTwitchCallback 真碼路徑（只 mock
 * Twitch OAuth HTTP、follow-sync 觸發、快取與 token 撤銷網路呼叫；
 * crypto/jwt 走真碼）。頻道 upsert 在 setImmediate 背景跑，輪詢等列
 * 到目標狀態。本機可用 PGlite socket server 驗證（--runInBand；
 * 單底層連線，advisory lock 互斥驗不到，最終以 CI postgres:17 為準）。
 * 另驗登入時的 DELETE twitch_tokens 只刪除並撤銷本人的實況主憑證。
 */

jest.mock("../../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../../test-helpers/pg-test-db").mockPrismaModule("auth_chan_pg")
);

jest.mock("../../../utils/twitch-oauth.client", () => ({
  exchangeCodeForToken: jest.fn(async () => ({
    access_token: "access-token-adv",
    refresh_token: "refresh-token-adv",
    expires_in: 3600,
    scope: ["user:read:follows"],
  })),
  fetchTwitchUser: jest.fn(),
  TWITCH_LOGIN_SCOPES: ["user:read:follows"],
  TWITCH_VIEWER_SCOPES: ["user:read:follows"],
  parseStoredScopes: jest.requireActual("../../../utils/twitch-oauth.client").parseStoredScopes,
  shouldKeepExistingToken: jest.requireActual("../../../utils/twitch-oauth.client")
    .shouldKeepExistingToken,
}));

// 存活探測 mock 掉，避免載入 token-refresh（其 OAuth client
// 不在上方 mock 內）；本測試的登入 scope 不觸發保留路徑。
jest.mock("../../../services/token-liveness", () => ({
  probeKeepCandidateToken: jest.fn(async () => null),
}));

jest.mock("../../../services/follow-sync.service", () => ({
  triggerFollowSyncForUser: jest.fn(async () => undefined),
}));

jest.mock("../../../services/twitch-token-revocation", () => ({
  revokeTwitchTokensBestEffort: jest.fn(async () => undefined),
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    delete: jest.fn(),
    invalidateTag: jest.fn(async () => undefined),
  },
}));

import { prisma } from "../../../db/prisma";
import { createPgTestDb, describePg } from "../../../../test-helpers/pg-test-db";
import { handleStreamerTwitchCallback } from "../auth.service";
import { revokeTwitchTokensBestEffort } from "../../../services/twitch-token-revocation";
import { encryptToken } from "../../../utils/crypto.utils";
import { exchangeCodeForToken, fetchTwitchUser } from "../../../utils/twitch-oauth.client";

const pg = createPgTestDb("auth_chan_pg");
const mockFetchUser = fetchTwitchUser as jest.Mock;

interface ChannelRow {
  streamerId: string | null;
  channelName: string;
  channelUrl: string | null;
  source: string;
  isMonitored: boolean;
  isLive: boolean;
  currentViewerCount: number | null;
  startedDay: string | null;
  lastCheckDay: string | null;
}

async function channelRow(twitchChannelId: string): Promise<ChannelRow | null> {
  const rows = await pg.query<ChannelRow>(
    `SELECT "streamerId", "channelName", "channelUrl", source, "isMonitored", "isLive",
            "currentViewerCount",
            to_char("currentStreamStartedAt", 'YYYY-MM-DD') AS "startedDay",
            to_char("lastLiveCheckAt", 'YYYY-MM-DD') AS "lastCheckDay"
     FROM channels WHERE "twitchChannelId" = $1`,
    [twitchChannelId]
  );
  return rows[0] ?? null;
}

/** 背景 setImmediate upsert：輪詢到 predicate 成立或逾時（逾時即失敗，不假綠） */
async function waitForChannel(
  twitchChannelId: string,
  predicate: (row: ChannelRow) => boolean
): Promise<ChannelRow> {
  const deadline = Date.now() + 15000;
  for (;;) {
    const row = await channelRow(twitchChannelId);
    if (row && predicate(row)) return row;
    if (Date.now() > deadline) {
      throw new Error(`channel upsert 未在時限內完成: ${JSON.stringify(row)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * 登入排程的 30 秒延遲任務（follow-sync 觸發）會讓 jest worker 掛住；
 * 攔截該次 setTimeout 改為不排程，其餘計時器照常。
 */
async function login(): Promise<void> {
  const original = global.setTimeout;
  const spy = jest
    .spyOn(global, "setTimeout")
    .mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      ms === 30000
        ? original(() => undefined, 0)
        : original(fn, ms, ...args)) as typeof setTimeout);
  try {
    await handleStreamerTwitchCallback("oauth-code-adv");
  } finally {
    spy.mockRestore();
  }
}

function mockUser(id: string, loginName: string): void {
  mockFetchUser.mockResolvedValue({
    id,
    login: loginName,
    display_name: loginName,
    profile_image_url: "https://example.invalid/avatar.png",
  });
}

describePg("auth 頻道 upsert CASE（PostgreSQL）", () => {
  beforeAll(() => pg.init());
  afterAll(() => pg.teardown(prisma));

  beforeEach(async () => {
    await pg.exec(
      `TRUNCATE TABLE channels, twitch_tokens, refresh_token_families, viewers, streamers CASCADE`
    );
  });

  it("停用外部頻道登入接回：source platform、重新監控、直播快取重設；監控中再登入保留快取", async () => {
    mockUser("twitch-auth-chan-pg", "authchanpg");
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl", "streamerId",
                             source, "isMonitored", "isLive", "currentViewerCount",
                             "currentStreamStartedAt", "lastLiveCheckAt", "updatedAt")
       VALUES ('channel-auth-pg', 'twitch-auth-chan-pg', 'oldname',
               'https://www.twitch.tv/oldname', NULL, 'external', false, true, 99,
               '2026-06-01 00:00:00'::timestamp, '2026-06-01 01:00:00'::timestamp,
               CURRENT_TIMESTAMP)`
    );

    await login();
    const reactivated = await waitForChannel(
      "twitch-auth-chan-pg",
      (row) => row.source === "platform" && row.isMonitored
    );
    expect(reactivated).toMatchObject({
      channelName: "authchanpg",
      channelUrl: "https://www.twitch.tv/authchanpg",
      source: "platform",
      isMonitored: true,
      // CASE ELSE 分支：停用轉啟用重設直播快取
      isLive: false,
      currentViewerCount: 0,
      startedDay: null,
      lastCheckDay: null,
    });
    expect(reactivated.streamerId).not.toBeNull();

    // 監控中直播快取有值時再登入：CASE THEN 分支全保留。等待條件
    // 登入前就成立，必須先等 updatedAt 離開種子值證明 upsert 落地，
    // 再重讀列斷言（直接斷言等待前讀到的舊列是假綠）
    await pg.exec(
      `UPDATE channels SET "isLive" = true, "currentViewerCount" = 42,
              "currentStreamStartedAt" = '2026-06-02 00:00:00'::timestamp,
              "lastLiveCheckAt" = '2026-06-02 01:00:00'::timestamp,
              "updatedAt" = '2026-01-01 00:00:00'::timestamp
       WHERE "twitchChannelId" = 'twitch-auth-chan-pg'`
    );
    // 舊 streamer token 應被第二次登入的 DELETE ... RETURNING 取代；
    // ownerType='viewer' 的列保留
    const streamerId = reactivated.streamerId;
    await pg.exec(
      `INSERT INTO twitch_tokens (id, "ownerType", "viewerId", "streamerId", "accessToken",
                                  "refreshToken", "updatedAt")
       VALUES ('token-viewer-keep', 'viewer', NULL, $1, 'enc-keep', NULL, CURRENT_TIMESTAMP)`,
      [streamerId]
    );
    (exchangeCodeForToken as jest.Mock).mockResolvedValueOnce({
      access_token: "access-token-adv-2",
      refresh_token: "refresh-token-adv-2",
      expires_in: 3600,
      scope: ["user:read:follows"],
    });
    await login();
    const deadline = Date.now() + 15000;
    for (;;) {
      const rows = await pg.query<{ updatedDay: string }>(
        `SELECT to_char("updatedAt", 'YYYY-MM-DD') AS "updatedDay" FROM channels
         WHERE "twitchChannelId" = 'twitch-auth-chan-pg'`
      );
      if (rows[0]!.updatedDay !== "2026-01-01") break;
      if (Date.now() > deadline) throw new Error("第二次 channel upsert 未落地");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const preserved = await channelRow("twitch-auth-chan-pg");
    expect(preserved).toMatchObject({
      source: "platform",
      isMonitored: true,
      isLive: true,
      currentViewerCount: 42,
      startedDay: "2026-06-02",
      lastCheckDay: "2026-06-02",
    });
    const tokens = await pg.query<{ id: string; ownerType: string }>(
      `SELECT id, "ownerType" FROM twitch_tokens ORDER BY "ownerType", id`
    );
    expect(tokens).toHaveLength(2);
    expect(tokens[0]!.ownerType).toBe("streamer");
    expect(tokens[1]).toEqual({ id: "token-viewer-keep", ownerType: "viewer" });
  });

  it("再登入只刪除並撤銷本人的舊憑證，他人的實況主憑證不動", async () => {
    mockUser("twitch-auth-own-pg", "authownpg");
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ('streamer-auth-own', 'twitch-auth-own-pg', 'Own', CURRENT_TIMESTAMP),
              ('streamer-auth-other', 'twitch-auth-other-pg', 'Other', CURRENT_TIMESTAMP)`
    );
    // 要用解得開的密文：解密失敗的舊憑證不會送撤銷，分不出有沒有波及他人
    const ownAccess = encryptToken("own-old-access");
    const otherAccess = encryptToken("other-access");
    await pg.exec(
      `INSERT INTO twitch_tokens (id, "ownerType", "streamerId", "accessToken", "updatedAt")
       VALUES ('token-own-old', 'streamer', 'streamer-auth-own', $1, CURRENT_TIMESTAMP),
              ('token-other', 'streamer', 'streamer-auth-other', $2, CURRENT_TIMESTAMP)`,
      [ownAccess, otherAccess]
    );
    const revokeMock = revokeTwitchTokensBestEffort as jest.Mock;
    revokeMock.mockClear();

    await login();
    await waitForChannel("twitch-auth-own-pg", (row) => row.isMonitored);

    const tokens = await pg.query<{ id: string; streamerId: string }>(
      `SELECT id, "streamerId" FROM twitch_tokens ORDER BY "streamerId"`
    );
    expect(tokens).toEqual([
      { id: "token-other", streamerId: "streamer-auth-other" },
      { id: expect.any(String), streamerId: "streamer-auth-own" },
    ]);
    expect(tokens[1]!.id).not.toBe("token-own-old");
    expect(revokeMock.mock.calls).toEqual([[[ownAccess]]]);
  });

  it("全新使用者無頻道列：insert platform + 監控中", async () => {
    mockUser("twitch-auth-fresh-pg", "authfreshpg");
    await login();
    const created = await waitForChannel("twitch-auth-fresh-pg", (row) => row.isMonitored);
    expect(created).toMatchObject({
      channelName: "authfreshpg",
      channelUrl: "https://www.twitch.tv/authfreshpg",
      source: "platform",
      isMonitored: true,
      isLive: false,
    });
    expect(created.streamerId).not.toBeNull();
  });
});
