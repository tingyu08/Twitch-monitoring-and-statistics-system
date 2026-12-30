/**
 * openapi-routes.test.ts 只比 method/path，
 * 後端改回應欄位名仍全綠。本測試用 openapi.yaml 同一份 schema 驗證
 * 實際回應形狀（required 為主、未文件化欄位嚴格模式為輔），並對真回應
 * 逐欄做改名/刪除變異自測，證明改名真的會紅。
 *
 * mock 只到 DB 邊界（prisma/cache）：controller/service/auth/validate
 * 全真跑，service 的欄位映射改名測得到。overview 回應另與前端共用
 * fixture 比對（docs/technical/api/fixtures/revenue-overview.json，
 * 前端收益頁測試拿同一份餵真圖表），後端改名兩邊一起紅。
 */
import fs from "fs";
import path from "path";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { TimeoutError } from "../utils/timeout.utils";

jest.mock("../db/prisma", () => {
  const mockPrisma: Record<string, unknown> = {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(),
    subscriptionSnapshot: { findFirst: jest.fn(), findMany: jest.fn() },
    viewer: {
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ consentVersion: 1, privacyConsent: null }),
      findUniqueOrThrow: jest.fn(),
    },
    viewerPrivacyConsent: { update: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) },
    twitchToken: { findFirst: jest.fn().mockResolvedValue(null) },
    privacyAuditLog: { create: jest.fn() },
  };
  (mockPrisma.$transaction as jest.Mock).mockImplementation(
    (fn: (tx: typeof mockPrisma) => unknown) => fn(mockPrisma)
  );
  return { prisma: mockPrisma };
});

jest.mock("../utils/cache-manager", () => ({
  cacheManager: {
    // 直通 factory：不快取，每次請求都真查（mock 的）DB
    getOrSetWithTags: jest.fn((_key: string, factory: () => Promise<unknown>) => factory()),
    get: jest.fn().mockReturnValue(undefined),
    set: jest.fn(),
    setWithTags: jest.fn(),
    delete: jest.fn(),
    deleteRevenueCache: jest.fn(),
  },
  CacheKeys: {
    revenueSubscriptions: (id: string, days: number) => `revenue:subscriptions:${id}:${days}`,
    revenueBits: (id: string, days: number) => `revenue:bits:${id}:${days}`,
    revenueOverview: (id: string) => `revenue:overview:${id}`,
    revenueTopSupporters: (id: string, limit: number, days: number) =>
      `revenue:${id}:top-supporters:${limit}:${days}d`,
  },
  CacheTTL: { SHORT: 30, MEDIUM: 180 },
  getAdaptiveTTL: jest.fn().mockReturnValue(60),
}));

jest.mock("../utils/viewer-eligibility", () => ({
  lockFollowOwnerEligible: jest.fn().mockResolvedValue(true),
  lockViewerEligible: jest.fn().mockResolvedValue(true),
}));
jest.mock("../utils/viewer-write-lock", () => ({
  lockViewerWrites: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../utils/esm-import", () => ({
  importTwurpleApi: jest.fn(),
  importTwurpleAuth: jest.fn(),
}));
jest.mock("../utils/crypto.utils", () => ({
  decryptToken: jest.fn((v: string) => `dec:${v}`),
  encryptToken: jest.fn((v: string) => `enc:${v}`),
}));
jest.mock("../services/twitch-token-revocation", () => ({
  revokeRefreshedTokensAfterRowDeleted: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../services/viewer-auth-snapshot.service", () => ({
  invalidateViewerAuthSnapshot: jest.fn(),
  getViewerTokenVersion: jest.fn().mockResolvedValue(1),
  getViewerAuthSnapshotById: jest.fn().mockResolvedValue(null),
}));
// consent 不用這兩支，但 viewer.controller import 會拉進來
jest.mock("../modules/streamer/streamer.service", () => ({
  getChannelGameStatsAndViewerTrendsForRange: jest.fn(),
}));
jest.mock("../modules/viewer/viewer-message-stats.service", () => ({
  getViewerMessageStats: jest.fn(),
}));

import { prisma } from "../db/prisma";
import revenueRouter from "../modules/streamer/revenue.routes";
import { ViewerController } from "../modules/viewer/viewer.controller";
import { requireAuth } from "../modules/auth/auth.middleware";
import { validateRequest } from "../middlewares/validate.middleware";
import * as viewerSchemas from "../modules/viewer/viewer.schema";
import { signAccessToken } from "../utils/jwt.utils";
import {
  expectResponseMatchesSchema,
  loadOpenApi,
  parseYaml,
  responseSchema,
  validateAgainstSchema,
} from "../../test-helpers/openapi-schema";

const doc = loadOpenApi();
const mockPrisma = prisma as unknown as {
  $queryRaw: jest.Mock;
  subscriptionSnapshot: { findFirst: jest.Mock; findMany: jest.Mock };
  viewer: { update: jest.Mock; updateMany: jest.Mock; findUniqueOrThrow: jest.Mock };
  privacyAuditLog: { create: jest.Mock };
};

const overviewFixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, "../../../docs/technical/api/fixtures/revenue-overview.json"),
    "utf8"
  )
);

const streamerCookie = `auth_token=${signAccessToken({
  streamerId: "streamer-1",
  twitchUserId: "111",
  displayName: "Streamer",
  role: "streamer",
})}`;
const viewerCookie = `auth_token=${signAccessToken({
  viewerId: "viewer-1",
  twitchUserId: "222",
  displayName: "Viewer",
  role: "streamer",
  tokenVersion: 1,
})}`;

function buildApp() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use("/api/streamer/revenue", revenueRouter);
  // consent 路由接線（path/method 存在性由 openapi-routes.test.ts 鎖），
  // 這裡真跑 requireAuth + validateRequest + controller + service
  const controller = new ViewerController();
  app.post(
    "/api/viewer/consent",
    requireAuth(["viewer"]),
    validateRequest(viewerSchemas.consentSchema),
    controller.consent
  );
  return app;
}

const app = buildApp();

/** $queryRaw 依 SQL 內容分派，不靠呼叫順序。 */
function dispatchQueryRaw(sql: string): unknown {
  if (sql.includes("FROM subscription_snapshots")) {
    return [
      {
        snapshotDate: new Date("2026-03-01T00:00:00Z"),
        tier1Count: 90,
        tier2Count: 10,
        tier3Count: 0,
        totalSubscribers: 100,
        estimatedRevenue: 500,
      },
      {
        snapshotDate: new Date("2026-03-30T00:00:00Z"),
        tier1Count: 100,
        tier2Count: 15,
        tier3Count: 5,
        totalSubscribers: 120,
        estimatedRevenue: 612.5,
      },
    ];
  }
  if (sql.includes("MAX(date)")) {
    return [{ latest: "2026-03-02" }];
  }
  if (sql.includes("LEFT JOIN LATERAL")) {
    return [{ userName: "fan1", totalBits: BigInt(1000), eventCount: BigInt(3) }];
  }
  if (sql.includes("COALESCE(SUM")) {
    // overview 本月 bits 彙總（對齊共用 fixture）
    return [{ totalBits: BigInt(8750), eventCount: BigInt(42) }];
  }
  if (sql.includes("FROM cheer_daily_agg")) {
    return [
      // cheer_daily_agg Int 欄回 number，非 BigInt
      { date: "2026-03-01", totalBits: 5000, eventCount: 30 },
      { date: "2026-03-02", totalBits: 3750, eventCount: 12 },
    ];
  }
  if (sql.includes("FROM cheer_events")) {
    return [{ userName: "fan1", totalBits: BigInt(1000), eventCount: BigInt(3) }];
  }
  throw new Error(`未預期的 $queryRaw SQL: ${sql.slice(0, 120)}`);
}

beforeEach(() => {
  jest.clearAllMocks();
  // overview monthToDate 依當天日期折算，凍結 3/15 才對得上共用
  // fixture（快照平均 600 × 15/30 = 300）；只凍 Date、不假造計時器
  jest.useFakeTimers({
    now: new Date("2026-03-15T12:00:00.000Z"),
    doNotFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "queueMicrotask",
      "hrtime",
      "nextTick",
      "performance",
    ],
  });
  mockPrisma.$queryRaw.mockImplementation((strings: TemplateStringsArray) =>
    Promise.resolve(dispatchQueryRaw(strings.join("?")))
  );
  mockPrisma.subscriptionSnapshot.findMany.mockResolvedValue([
    { estimatedRevenue: 587.5 },
    { estimatedRevenue: 612.5 },
  ]);
  mockPrisma.subscriptionSnapshot.findFirst.mockResolvedValue({
    totalSubscribers: 120,
    estimatedRevenue: 612.5,
    tier1Count: 100,
    tier2Count: 15,
    tier3Count: 5,
  });
  mockPrisma.viewer.findUniqueOrThrow.mockResolvedValue({
    id: "viewer-1",
    twitchUserId: "222",
    consentedAt: new Date("2026-03-30T00:00:00Z"),
    consentVersion: 2,
  });
  mockPrisma.privacyAuditLog.create.mockResolvedValue({});
});

afterEach(() => {
  jest.useRealTimers();
});

describe("openapi.yaml 本身合法（WD parser 防線）", () => {
  it("整份文件可解析、無重複 key（曾有 7 處重複 parameters）", () => {
    expect(Object.keys(doc.paths).length).toBeGreaterThanOrEqual(80);
    expect(Object.keys(doc.schemas).length).toBeGreaterThan(20);
  });

  it("parser 對重複 key throw", () => {
    expect(() => parseYaml("a:\n  parameters: [1]\n  parameters: [2]\n")).toThrow(/重複 key/);
  });

  it("查不到回應 schema 時 throw，不假綠", () => {
    expect(() => responseSchema(doc, "get", "/api/streamer/revenue/overview", 418)).toThrow();
    expect(() => responseSchema(doc, "get", "/api/not-a-route", 200)).toThrow();
  });
});

describe("收益端點回應符合 openapi schema（真 controller/service，mock DB）", () => {
  it("GET overview 符合 RevenueOverview 且等於前後端共用 fixture", async () => {
    const res = await request(app)
      .get("/api/streamer/revenue/overview")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(200);
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/overview", 200, res.body);
    expect(res.body).toEqual(overviewFixture);
  });

  it("GET subscriptions 符合 SubscriptionRevenuePoint[]", async () => {
    const res = await request(app)
      .get("/api/streamer/revenue/subscriptions?days=30")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/subscriptions", 200, res.body);
  });

  it("GET bits 符合 BitsRevenuePoint[]", async () => {
    const res = await request(app)
      .get("/api/streamer/revenue/bits?days=30")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/bits", 200, res.body);
  });

  it("GET top-supporters 符合 TopSupporter[]", async () => {
    const res = await request(app)
      .get("/api/streamer/revenue/top-supporters?limit=5")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/top-supporters", 200, res.body);
  });

  it("未登入 401 符合 Error schema（真 requireAuth）", async () => {
    const res = await request(app).get("/api/streamer/revenue/overview");
    expect(res.status).toBe(401);
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/overview", 401, res.body);
  });

  it("查詢逾時 504 符合 Error schema", async () => {
    mockPrisma.subscriptionSnapshot.findFirst.mockRejectedValue(
      new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT")
    );
    const res = await request(app)
      .get("/api/streamer/revenue/overview")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(504);
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/overview", 504, res.body);
  });
});

describe("viewer consent 回應符合 openapi schema", () => {
  it("POST consent 成功符合 ViewerConsentResponse", async () => {
    const res = await request(app)
      .post("/api/viewer/consent")
      .set("Cookie", viewerCookie)
      .send({ consented: true, consentVersion: 2 });
    expect(res.status).toBe(200);
    expectResponseMatchesSchema(doc, "post", "/api/viewer/consent", 200, res.body);
  });

  it("POST consent body 型別錯誤 400 符合 Error schema（真 validateRequest）", async () => {
    const res = await request(app)
      .post("/api/viewer/consent")
      .set("Cookie", viewerCookie)
      .send({ consented: "yes" });
    expect(res.status).toBe(400);
    expectResponseMatchesSchema(doc, "post", "/api/viewer/consent", 400, res.body);
  });
});

describe("變異自測：真回應逐欄改名/刪除都必須被 schema 擋下", () => {
  /** 收集物件所有欄位路徑（含巢狀、陣列首元素）。 */
  function fieldPaths(value: unknown, prefix: string[] = []): string[][] {
    if (Array.isArray(value)) return value.length ? fieldPaths(value[0], [...prefix, "0"]) : [];
    if (value && typeof value === "object") {
      return Object.entries(value).flatMap(([key, v]) => [
        [...prefix, key],
        ...fieldPaths(v, [...prefix, key]),
      ]);
    }
    return [];
  }

  function mutate(body: unknown, pathParts: string[], mode: "rename" | "delete"): unknown {
    const copy = JSON.parse(JSON.stringify(body));
    let target: Record<string, unknown> = copy;
    for (const part of pathParts.slice(0, -1)) {
      target = target[part] as Record<string, unknown>;
    }
    const last = pathParts[pathParts.length - 1];
    if (mode === "delete") delete target[last!];
    else {
      target[`${last}Renamed`] = target[last!];
      delete target[last!];
    }
    return copy;
  }

  // 明列選填欄位：刪掉合法（改名仍須被嚴格模式擋下）
  // monthToDate 本版選填（舊後端缺欄，前端強制處理缺欄）；
  // 內層欄位仍必填、逐欄刪除須被擋。hasSnapshot 同為舊後端缺欄
  const OPTIONAL_PATHS = new Set(["stale", "monthToDate", "subscriptions.hasSnapshot"]);

  it.each([
    ["get", "/api/streamer/revenue/overview", "/api/streamer/revenue/overview", streamerCookie],
    [
      "get",
      "/api/streamer/revenue/subscriptions?days=30",
      "/api/streamer/revenue/subscriptions",
      streamerCookie,
    ],
    ["get", "/api/streamer/revenue/bits?days=30", "/api/streamer/revenue/bits", streamerCookie],
    [
      "get",
      "/api/streamer/revenue/top-supporters?limit=5",
      "/api/streamer/revenue/top-supporters",
      streamerCookie,
    ],
  ])("%s %s 逐欄變異", async (method, url, pathName, cookie) => {
    const res = await request(app).get(url).set("Cookie", cookie);
    expect(res.status).toBe(200);
    const schema = responseSchema(doc, method, pathName, 200);
    expect(validateAgainstSchema(doc, schema, res.body)).toEqual([]);

    const paths = fieldPaths(res.body);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      const label = p.join(".");
      const renamed = mutate(res.body, p, "rename");
      expect({
        label,
        errors: validateAgainstSchema(doc, schema, renamed),
      }).toEqual({ label, errors: expect.arrayContaining([expect.any(String)]) });

      if (!OPTIONAL_PATHS.has(label)) {
        const deleted = mutate(res.body, p, "delete");
        expect({
          label,
          errors: validateAgainstSchema(doc, schema, deleted),
        }).toEqual({ label, errors: expect.arrayContaining([expect.any(String)]) });
      }
    }
  });

  it("型別錯誤被擋下", () => {
    const schema = responseSchema(doc, "get", "/api/streamer/revenue/overview", 200);
    const broken = JSON.parse(JSON.stringify(overviewFixture));
    broken.subscriptions.current = "120";
    expect(validateAgainstSchema(doc, schema, broken)).not.toEqual([]);
  });
});
