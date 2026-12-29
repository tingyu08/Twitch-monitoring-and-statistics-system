/**
 * HTTP → 真 PostgreSQL 的端到端整合測試。
 *
 * 既有「整合測試」都 mock Prisma/service，路由掛載、middleware、validate、
 * JWT、crypto、快取失效與真 SQL 之間的接線從未一起跑過。本檔用真 App
 * （src/app.ts default export）+ supertest + createPgTestDb（獨立 schema
 * 重放 migrations），只在外部網路邊界攔截：
 * - Twitch OAuth：axios post/get 只認 oauth2/token 與 helix/users，
 *   其他 URL throw（client 的參數組裝、回應解析都真跑）；
 * - Twitch token 撤銷：global.fetch 只認 oauth2/revoke，並記錄明文 token，
 *   可斷言刪帳真的把舊 token 送去撤銷；
 * - 追蹤同步觸發：登入後 30 秒才跑的背景 job，mock 掉避免真打 Helix。
 * 其餘全真：db/prisma 是指向測試 schema 的真 PrismaClient，快取走
 * cacheManager 記憶體層（不手動清快取，清快取會遮掉失效回歸）。
 *
 * 三條流程各用獨立使用者（/me 會預熱 channels 快取，共用使用者會把
 * 種子 follow 之前的空清單快取 180 秒）：
 * 1. 登入（exchange）→ /me：DB 列、token 加密落庫、/me 以 DB 為準；
 * 2. 心跳 → 清單：先讀清單（0 分鐘、快取已熱）→ heartbeat → flush →
 *    清單變 10 分鐘，證明 flush 的 viewer tag 失效真的生效；
 * 3. 刪帳 → 舊 token 失效：冷靜期內 token 仍有效、未到期執行不處理，
 *    到期匿名化後 access/refresh/extension 三種舊 token 全 401，
 *    同帳號重新登入建新列且舊 token 仍失效。
 *
 * TEST_POSTGRES_URL 未設時整檔 skip（CI 已設 postgres:17）；本機可用
 * PGlite socket server 實跑（--runInBand，單底層連線下背景 tx 可能
 * 交錯，偶發紅先懷疑它，最終以 CI 為準）。
 * 注意：多實例部署時其他實例的 tokenVersion 本機快取最多 60 秒仍接受
 * 舊 token（既定取捨），單程序測試驗不到該窗。
 */

// import app 前先關 Redis：本機 .env 若有 REDIS_URL，import 會建 BullMQ 連線
process.env.REDIS_URL = "";

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("http_db")
);
jest.mock("../../jobs/sync-user-follows.job", () => ({
  triggerFollowSyncForUser: jest.fn().mockResolvedValue(undefined),
  queueViewerSummaryRefresh: jest.fn(),
}));
// 同意完成會觸發追蹤同步（真打 Helix），整合測試只驗同意落庫，mock 掉觸發
jest.mock("../../services/follow-sync.service", () => ({
  ...jest.requireActual("../../services/follow-sync.service"),
  triggerFollowSyncForUser: jest.fn().mockResolvedValue(undefined),
  triggerFollowSyncAfterConsent: jest.fn().mockResolvedValue(undefined),
}));

import axios from "axios";
import request from "supertest";
import type { Express } from "express";
import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { decryptToken } from "../../utils/crypto.utils";
import {
  flushHeartbeatBuffer,
  _resetHeartbeatStateForTesting,
} from "../../modules/extension/heartbeat-ingest.service";
import { accountDeletionService } from "../../services/account-deletion.service";
import {
  getFollowedChannels,
  syncSummaryStatsFromLifetime,
} from "../../modules/viewer/viewer.service";

const pg = createPgTestDb("http_db");

interface FakeTwitchUser {
  id: string;
  login: string;
  displayName: string;
}

/** code → 使用者；axios mock 依此發 token，fetchTwitchUser 再由 token 反查 */
const usersByCode = new Map<string, FakeTwitchUser>();
const usersByAccessToken = new Map<string, FakeTwitchUser>();
/** 送去 Twitch 撤銷的明文 token（fetch mock 記錄） */
const revokedPlainTokens: string[] = [];
/** 登入 30 秒背景 timer 的 handle，afterAll 清掉免拖住 jest 程序 */
const loginTimers: NodeJS.Timeout[] = [];

let app: Express;
let originalFetch: typeof fetch;

function installTwitchNetworkMocks(): void {
  jest
    .spyOn(axios, "post")
    .mockImplementation(async (url: string, data?: unknown, _config?: unknown) => {
      if (!String(url).includes("/oauth2/token")) {
        throw new Error(`未預期的 axios.post：${String(url)}`);
      }
      // token 參數改走 form body，不再是 query params。
      const params = Object.fromEntries(new URLSearchParams(String(data ?? "")));
      const user = usersByCode.get(params.code ?? "");
      if (!user) {
        throw new Error(`未登記的 authorization code：${params.code ?? ""}`);
      }
      const accessToken = `twitch-access-${user.id}-${Math.random().toString(36).slice(2, 8)}`;
      const refreshToken = `twitch-refresh-${user.id}-${Math.random().toString(36).slice(2, 8)}`;
      usersByAccessToken.set(accessToken, user);
      return {
        data: {
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: 3600,
          scope: [],
        },
      } as never;
    });

  jest.spyOn(axios, "get").mockImplementation(async (url: string, config?: unknown) => {
    if (!String(url).includes("/helix/users")) {
      throw new Error(`未預期的 axios.get：${String(url)}`);
    }
    const headers = (config as { headers?: Record<string, string> } | undefined)?.headers ?? {};
    const token = (headers.Authorization ?? "").replace(/^Bearer /, "");
    const user = usersByAccessToken.get(token);
    if (!user) {
      throw new Error("helix/users 收到未登記的 access token");
    }
    return {
      data: {
        data: [
          {
            id: user.id,
            login: user.login,
            display_name: user.displayName,
            profile_image_url: `https://example.com/${user.login}.png`,
          },
        ],
      },
    } as never;
  });

  originalFetch = global.fetch;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("/oauth2/revoke")) {
      throw new Error(`未預期的 fetch：${url}`);
    }
    const body = init?.body as URLSearchParams | undefined;
    const token = body?.get("token");
    if (token) revokedPlainTokens.push(token);
    return { ok: true, status: 200 } as Response;
  }) as typeof fetch;
}

interface LoggedInUser {
  user: FakeTwitchUser;
  accessToken: string;
  refreshToken: string;
  viewerId: string;
  streamerId: string;
  cookie: string;
  refreshCookie: string;
}

/**
 * 走真 exchange 登入。登入尾巴有一個未 unref 的 30 秒 setTimeout
 * （追蹤同步觸發），只在 exchange 期間攔截 setTimeout 記錄 handle，
 * afterAll 清掉；不用 fake timers（DB 重試的 sleep 會卡死）。
 */
async function login(user: FakeTwitchUser): Promise<LoggedInUser> {
  const code = `code-${user.id}-${Math.random().toString(36).slice(2, 8)}`;
  usersByCode.set(code, user);

  const realSetTimeout = global.setTimeout;
  global.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(fn, ms, ...args);
    if (ms === 30000) loginTimers.push(handle);
    return handle;
  }) as typeof setTimeout;
  let res: request.Response;
  try {
    res = await request(app).post("/auth/twitch/exchange").send({ code });
  } finally {
    global.setTimeout = realSetTimeout;
  }
  expect(res.status).toBe(200);
  const { accessToken, refreshToken } = res.body as { accessToken: string; refreshToken: string };
  expect(accessToken).toBeTruthy();
  expect(refreshToken).toBeTruthy();

  const viewer = await prisma.viewer.findUnique({
    where: { twitchUserId: user.id },
    select: { id: true },
  });
  const streamer = await prisma.streamer.findUnique({
    where: { twitchUserId: user.id },
    select: { id: true },
  });
  if (!viewer || !streamer) throw new Error("登入後 DB 應有 viewer/streamer 列");

  // 自己頻道的 upsert 在 setImmediate 背景跑，輪詢 DB 等它落地，
  // 後續流程（尤其刪帳接回頻道）才不會跟它競態
  await waitFor(async () => {
    const channel = await prisma.channel.findUnique({
      where: { twitchChannelId: user.id },
      select: { streamerId: true },
    });
    return channel?.streamerId === streamer.id;
  });

  return {
    user,
    accessToken,
    refreshToken,
    viewerId: viewer.id,
    streamerId: streamer.id,
    cookie: `auth_token=${accessToken}`,
    refreshCookie: `refresh_token=${refreshToken}`,
  };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("waitFor 逾時");
}

describePg("HTTP → 真 PostgreSQL 整合", () => {
  beforeAll(async () => {
    installTwitchNetworkMocks();
    await pg.init();
    // babel-jest 動態 import 的 default 可能多包一層，解到 express app 本體
    let appModule: unknown = await import("../../app");
    while (
      appModule &&
      typeof appModule === "object" &&
      "default" in (appModule as Record<string, unknown>)
    ) {
      appModule = (appModule as Record<string, unknown>).default;
    }
    app = appModule as Express;
  }, 60000);

  afterAll(async () => {
    for (const handle of loginTimers) clearTimeout(handle);
    _resetHeartbeatStateForTesting();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    await pg.teardown(prisma);
  });

  it("登入 → /me：DB 落列、Twitch token 加密、/me 以 DB 為準", async () => {
    const session = await login({ id: "900001", login: "httpdb_login", displayName: "登入測試" });

    // 明確同意模式：登入不寫同意，主動同意才寫現行版本
    const consent = await request(app)
      .post("/api/viewer/consent")
      .set("Cookie", session.cookie)
      .send({ consented: true, consentVersion: 2 });
    expect(consent.status).toBe(200);

    // twitch_tokens 真落庫且加密：解密要能還原成 Twitch 發的明文
    const tokenRows = await prisma.twitchToken.findMany({
      where: { viewerId: session.viewerId },
      select: { accessToken: true, refreshToken: true, status: true, ownerType: true },
    });
    expect(tokenRows).toHaveLength(1);
    const plainAccess = decryptToken(tokenRows[0]!.accessToken);
    expect(plainAccess).toMatch(/^twitch-access-900001-/);
    expect(tokenRows[0]!.accessToken).not.toContain(plainAccess);
    expect(decryptToken(tokenRows[0]!.refreshToken ?? "")).toMatch(/^twitch-refresh-900001-/);
    expect(tokenRows[0]!.status).toBe("active");

    const me = await request(app).get("/api/auth/me").set("Cookie", session.cookie);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      viewerId: session.viewerId,
      streamerId: session.streamerId,
      twitchUserId: "900001",
      displayName: "登入測試",
      channelUrl: "https://www.twitch.tv/httpdb_login",
    });
    expect(me.body.consentedAt).toBeTruthy();

    // 改 DB 的 streamer displayName 後 /me 跟著變：證明回的是 DB 現值，
    // 不是登入時寫進 JWT 的快取副本（JWT 裡仍是舊名）
    await prisma.streamer.update({
      where: { id: session.streamerId },
      data: { displayName: "改名後" },
    });
    const meAfterRename = await request(app).get("/api/auth/me").set("Cookie", session.cookie);
    expect(meAfterRename.status).toBe(200);
    expect(meAfterRename.body.displayName).toBe("改名後");

    // 無 cookie：401（auth.middleware 現行只回 {error}、無 code，鎖現行）
    const anonymous = await request(app).get("/api/auth/me");
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toMatchObject({ error: "Unauthorized" });

    // /me 背景預熱 channels 快取，等它落地免 teardown 時還在查已 drop 的 schema
    await getFollowedChannels(session.viewerId);
  });

  it("心跳 → 清單：flush 後清單快取失效、觀看分鐘更新", async () => {
    const session = await login({ id: "900002", login: "httpdb_hb", displayName: "心跳測試" });

    // 未同意心跳回 ignored paused，先完成明確同意才會真的收集
    const consent = await request(app)
      .post("/api/viewer/consent")
      .set("Cookie", session.cookie)
      .send({ consented: true, consentVersion: 2 });
    expect(consent.status).toBe(200);
    // 同意界線：起點早於 consentedAt 的區段會被 flush 拒收，
    // 本案驗的是 11 分鐘前區段的落地，把同意時間回填到區段之前。
    await prisma.viewer.update({
      where: { id: session.viewerId },
      data: { consentedAt: new Date(Date.now() - 86400_000) },
    });

    // 種子：被追蹤的外部頻道（名稱小寫，heartbeat 查詢轉小寫精確比對）
    const channel = await prisma.channel.create({
      data: {
        twitchChannelId: "800002",
        channelName: "httpdb_watched",
        channelUrl: "https://www.twitch.tv/httpdb_watched",
        source: "external",
      },
      select: { id: true },
    });
    await prisma.userFollow.create({
      data: { userId: session.viewerId, userType: "viewer", channelId: channel.id },
    });

    // 先讀清單把快取弄熱：此時 0 分鐘；之後心跳若沒失效快取，
    // 第二次讀會繼續回 0，這條測試就抓得到
    const before = await request(app).get("/api/viewer/channels").set("Cookie", session.cookie);
    expect(before.status).toBe(200);
    const beforeRow = (before.body as Array<Record<string, unknown>>).find(
      (row) => row.channelName === "httpdb_watched"
    );
    expect(beforeRow).toBeTruthy();
    expect(beforeRow?.totalWatchMinutes).toBe(0);

    // extension token 走真端點換發（cookie → JWT，tokenVersion 對 DB）
    const extTokenRes = await request(app)
      .post("/api/extension/auth-token")
      .set("Cookie", session.cookie);
    expect(extTokenRes.status).toBe(200);
    const extensionToken = (extTokenRes.body as { token: string }).token;
    expect(extensionToken).toBeTruthy();

    // 650 秒（非整分鐘）分得出 FLOOR 與 ROUND；起點 11 分鐘前不被未來裁剪
    const startMs = Math.floor((Date.now() - 11 * 60_000) / 1000) * 1000;
    const heartbeat = await request(app)
      .post("/api/extension/heartbeat")
      .set("Authorization", `Bearer ${extensionToken}`)
      .send({
        channelName: "httpdb_watched",
        timestamp: new Date(startMs).toISOString(),
        duration: 650,
      });
    expect(heartbeat.status).toBe(200);
    // 未追蹤/過期/暫停/重複也回 200，必須精確等於 {success:true}
    expect(heartbeat.body).toEqual({ success: true });

    await flushHeartbeatBuffer();
    // flush 失敗只重排不 reject，斷言 DB 落地而非回傳值
    const daily = await prisma.viewerChannelDailyStat.findMany({
      where: { viewerId: session.viewerId, channelId: channel.id },
      select: { watchSeconds: true, source: true },
    });
    expect(daily).toEqual([{ watchSeconds: 650, source: "extension" }]);
    const lifetime = await prisma.viewerChannelLifetimeStats.findUnique({
      where: { viewerId_channelId: { viewerId: session.viewerId, channelId: channel.id } },
      select: { totalWatchTimeMinutes: true },
    });
    expect(lifetime?.totalWatchTimeMinutes).toBe(10);
    // 清單走 summary SQL 聯集路徑時不寫 summary 列；若 SQL 壞掉靜默退回
    // buildFollowedChannelsFromSource，persistSummaryRows 會寫入，這裡抓得到
    const summaryCount = await prisma.viewerChannelSummary.count({
      where: { viewerId: session.viewerId },
    });
    expect(summaryCount).toBe(0);

    const after = await request(app).get("/api/viewer/channels").set("Cookie", session.cookie);
    expect(after.status).toBe(200);
    const afterRow = (after.body as Array<Record<string, unknown>>).find(
      (row) => row.channelName === "httpdb_watched"
    );
    expect(afterRow?.totalWatchMinutes).toBe(10);
    expect(afterRow?.lastWatched).toBe(new Date(startMs + 650_000).toISOString());

    // 背景摘要同步等它排完，免 teardown 競態
    await syncSummaryStatsFromLifetime(session.viewerId);
  });

  // 入站檢查讀快取的 auth snapshot，flush 讀 DB：先送一筆把快取弄熱再
  // 切換開關，切換時沒讓快取失效的話，兩個方向都會照舊狀態回應
  it("關閉每日觀看時數 → 心跳立刻回未記錄，重新開啟立刻恢復收下", async () => {
    const session = await login({ id: "900005", login: "httpdb_daily", displayName: "開關測試" });
    const consent = await request(app)
      .post("/api/viewer/consent")
      .set("Cookie", session.cookie)
      .send({ consented: true, consentVersion: 2 });
    expect(consent.status).toBe(200);
    await prisma.channel.create({
      data: {
        twitchChannelId: "800005",
        channelName: "httpdb_daily_ch",
        channelUrl: "https://www.twitch.tv/httpdb_daily_ch",
        source: "external",
      },
    });
    const extTokenRes = await request(app)
      .post("/api/extension/auth-token")
      .set("Cookie", session.cookie);
    const extensionToken = (extTokenRes.body as { token: string }).token;

    const sendHeartbeat = async (minutesAgo: number): Promise<unknown> => {
      const res = await request(app)
        .post("/api/extension/heartbeat")
        .set("Authorization", `Bearer ${extensionToken}`)
        .send({
          channelName: "httpdb_daily_ch",
          timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
          duration: 60,
        });
      expect(res.status).toBe(200);
      return res.body;
    };
    const setDailyWatchTime = async (enabled: boolean): Promise<void> => {
      const res = await request(app)
        .patch("/api/viewer/pref/status")
        .set("Cookie", session.cookie)
        .send({ collectDailyWatchTime: enabled });
      expect(res.status).toBe(200);
    };

    expect(await sendHeartbeat(9)).toEqual({ success: true });
    await setDailyWatchTime(false);
    expect(await sendHeartbeat(6)).toEqual({ success: true, ignored: "paused" });
    await setDailyWatchTime(true);
    expect(await sendHeartbeat(3)).toEqual({ success: true });

    // 清空本案留下的 buffer，免得計時器在後續案例或 teardown 時才寫入
    await flushHeartbeatBuffer();
  });

  // 輕量併發負載——真 App + 真 PG 併發打
  // 需登入的 DB endpoint，斷言零 5xx、寬鬆延遲門檻、每回應帶
  // X-Request-Id。抓正確性退化，不是容量測試（見 docs/guides/load-testing.md）。
  // 請求數控制在 api rate limit（100/15min）內。
  it("併發 burst：30 個需登入請求零 5xx 且帶 request id", async () => {
    const user: FakeTwitchUser = { id: "900004", login: "httpdb_load", displayName: "負載測試" };
    const session = await login(user);

    const paths = ["/api/auth/me", "/api/viewer/channels"];
    const startedAt = Date.now();
    const responses = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        request(app)
          .get(paths[i % paths.length]!)
          .set("Cookie", session.cookie)
          .set("X-Request-Id", `load-burst-${i}`)
      )
    );
    const elapsedMs = Date.now() - startedAt;

    for (const [i, res] of responses.entries()) {
      expect(res.status).toBe(200);
      // 上游 request id 透傳到回應標頭
      expect(res.headers["x-request-id"]).toBe(`load-burst-${i}`);
    }
    // 寬鬆門檻：CI 共用機器 + 測試池 2 條連線，只擋數量級退化
    expect(elapsedMs).toBeLessThan(30_000);
  });

  it("刪帳 → 舊 token 失效：冷靜期有效、到期匿名化後三種 token 全 401、重登建新列", async () => {
    const user: FakeTwitchUser = { id: "900003", login: "httpdb_del", displayName: "刪帳測試" };
    const session = await login(user);
    const versionBefore = (
      await prisma.viewer.findUnique({
        where: { id: session.viewerId },
        select: { tokenVersion: true },
      })
    )?.tokenVersion;

    // 先成功打 /me 把 tokenVersion 快取與 snapshot 快取都弄熱，
    // 之後 401 才證明刪帳真的清了快取、不是剛好沒快取
    const meBefore = await request(app).get("/api/auth/me").set("Cookie", session.cookie);
    expect(meBefore.status).toBe(200);
    const extTokenRes = await request(app)
      .post("/api/extension/auth-token")
      .set("Cookie", session.cookie);
    const extensionToken = (extTokenRes.body as { token: string }).token;

    const deleteRes = await request(app)
      .post("/api/viewer/privacy/delete-account")
      .set("Cookie", session.cookie)
      .send({});
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body).toMatchObject({ success: true, coolingPeriodDays: 7 });

    // 冷靜期語意：未到期執行不處理，舊 token 仍可用
    const notDue = await accountDeletionService.executeExpiredDeletions();
    expect(notDue).toEqual({ processed: 0, success: 0, failed: 0 });
    const meCooling = await request(app).get("/api/auth/me").set("Cookie", session.cookie);
    expect(meCooling.status).toBe(200);

    // 把到期時間改到過去，走 cron 入口執行（不直接呼叫匿名化內部）
    await prisma.deletionRequest.update({
      where: { viewerId: session.viewerId },
      data: { executionScheduledAt: new Date(Date.now() - 60_000) },
    });
    const executed = await accountDeletionService.executeExpiredDeletions();
    expect(executed).toEqual({ processed: 1, success: 1, failed: 0 });

    // 匿名化、tokenVersion +1、Twitch token 列清空，
    // 且明文舊 token 真的送去 Twitch 撤銷
    const viewerAfter = await prisma.viewer.findUnique({
      where: { id: session.viewerId },
      select: { isAnonymized: true, twitchUserId: true, tokenVersion: true },
    });
    expect(viewerAfter?.isAnonymized).toBe(true);
    expect(viewerAfter?.twitchUserId).not.toBe(user.id);
    expect(viewerAfter?.tokenVersion).toBe((versionBefore ?? 0) + 1);
    expect(await prisma.twitchToken.count({ where: { viewerId: session.viewerId } })).toBe(0);
    expect(revokedPlainTokens.some((t) => t.startsWith(`twitch-access-${user.id}-`))).toBe(true);
    expect(revokedPlainTokens.some((t) => t.startsWith(`twitch-refresh-${user.id}-`))).toBe(true);

    // 舊 access token：401 Token expired（tokenVersion 不符）
    const meAfter = await request(app).get("/api/auth/me").set("Cookie", session.cookie);
    expect(meAfter.status).toBe(401);
    expect(meAfter.body).toMatchObject({ error: "Token expired" });

    // 舊 refresh token：401 + code（手動帶 cookie，不用 agent，
    // 免 refresh 失敗清 cookie 後後續斷言變成沒帶 cookie 的假綠）
    const refreshAfter = await request(app)
      .post("/api/auth/refresh")
      .set("Cookie", session.refreshCookie);
    expect(refreshAfter.status).toBe(401);
    expect(refreshAfter.body).toMatchObject({ code: "AUTH_TOKEN_INVALIDATED" });

    // 舊 extension token：401
    const heartbeatAfter = await request(app)
      .post("/api/extension/heartbeat")
      .set("Authorization", `Bearer ${extensionToken}`)
      .send({
        channelName: "httpdb_del",
        timestamp: new Date(Date.now() - 60_000).toISOString(),
        duration: 60,
      });
    expect(heartbeatAfter.status).toBe(401);
    expect(heartbeatAfter.body).toMatchObject({ error: "Token has been invalidated" });

    // 同一 Twitch 帳號重新登入：建新 viewer 列、頻道接回新 streamer、
    // 刪除狀態乾淨，舊 token 仍失效（抓 viewer-auth:twitch 快取未清）
    const relogin = await login(user);
    expect(relogin.viewerId).not.toBe(session.viewerId);
    const meRelogin = await request(app).get("/api/auth/me").set("Cookie", relogin.cookie);
    expect(meRelogin.status).toBe(200);
    expect(meRelogin.body.viewerId).toBe(relogin.viewerId);
    const deletionStatus = await request(app)
      .get("/api/viewer/privacy/deletion-status")
      .set("Cookie", relogin.cookie);
    expect(deletionStatus.status).toBe(200);
    expect(deletionStatus.body).toEqual({ hasPendingDeletion: false });
    const meOldToken = await request(app).get("/api/auth/me").set("Cookie", session.cookie);
    expect(meOldToken.status).toBe(401);

    await getFollowedChannels(relogin.viewerId);
  });
});
