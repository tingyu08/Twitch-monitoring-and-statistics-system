/**
 * health.routes.ts 補充測試（覆蓋未涵蓋路由）
 */

jest.mock("../../../services/chat-listener-manager", () => ({
  chatListenerManager: {
    getHealthStatus: jest.fn().mockReturnValue({ status: "healthy" }),
    getStats: jest.fn().mockReturnValue({ activeListeners: 2, totalMessages: 100 }),
    getChannels: jest.fn().mockReturnValue([
      {
        channelName: "testchan",
        isLive: true,
        priority: 1,
        lastActivity: new Date().toISOString(),
      },
    ]),
  },
}));

jest.mock("../../../services/twitch-chat.service", () => ({
  twurpleChatService: {
    getStatus: jest.fn().mockReturnValue({ connected: true, channelCount: 3 }),
    isUnavailable: jest.fn().mockReturnValue(false),
  },
}));

jest.mock("../../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn().mockResolvedValue([{ "1": 1 }]),
  },
}));

// QA：migration 守衛另有單元測試，health 測試預設無 pending
jest.mock("../../../utils/migration-guard", () => ({
  getPendingMigrations: jest.fn().mockResolvedValue([]),
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getStats: jest.fn().mockReturnValue({ hits: 10, misses: 2, size: 12 }),
  },
}));

// 第 2 輪審查 L1：/detailed、/listeners、/distributed 已加 auth；既有功能測試
// 把兩個 middleware mock 成直接放行，接線（401/403/200）另見 health.routes.auth.test.ts。
jest.mock("../../auth/auth.middleware", () => ({
  requireAuth: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  requireAdmin: (_req: Request, _res: Response, next: NextFunction) => next(),
}));

jest.mock("../../../services/distributed-coordinator", () => ({
  distributedCoordinator: {
    getAllInstances: jest.fn().mockResolvedValue([]),
    getChannelLocks: jest.fn().mockResolvedValue([]),
    getInstanceId: jest.fn().mockReturnValue("inst-1"),
    getAcquiredChannels: jest.fn().mockReturnValue(["chan1"]),
  },
}));

import request from "supertest";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { healthRoutes } from "../health.routes";
import { resetHealthCacheForTests } from "../health.service";
import { recordJobRun, resetJobStatusForTests } from "../../../utils/job-status";
import { prisma } from "../../../db/prisma";
import { logger } from "../../../utils/logger";
import { chatListenerManager } from "../../../services/chat-listener-manager";
import {
  markStartupFailure,
  markStartupSuccess,
  resetStartupStateForTests,
} from "../../../utils/startup-state";

const app = express();
app.use(express.json());
app.use("/api/health", healthRoutes);

describe("health.routes", () => {
  const originalDistributedMode = process.env.ENABLE_DISTRIBUTED_MODE;

  beforeEach(() => {
    jest.clearAllMocks();
    // Restore all mock implementations (clearAllMocks does not reset mockImplementation)
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ "1": 1 }]);
    (chatListenerManager.getHealthStatus as jest.Mock).mockReturnValue({ status: "healthy" });
    (chatListenerManager.getStats as jest.Mock).mockReturnValue({
      activeListeners: 2,
      totalMessages: 100,
    });
    (chatListenerManager.getChannels as jest.Mock).mockReturnValue([
      {
        channelName: "testchan",
        isLive: true,
        priority: 1,
        lastActivity: new Date().toISOString(),
      },
    ]);
    process.env.ENABLE_DISTRIBUTED_MODE = originalDistributedMode;
    resetStartupStateForTests();
    resetHealthCacheForTests();
  });

  afterAll(() => {
    process.env.ENABLE_DISTRIBUTED_MODE = originalDistributedMode;
  });

  // ====================================================
  // GET /ping
  // ====================================================
  describe("GET /ping", () => {
    it("returns status ok", async () => {
      const res = await request(app).get("/api/health/ping");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ok");
      expect(res.body).toHaveProperty("uptime");
    });
  });

  // ====================================================
  // GET /
  // ====================================================
  describe("GET /", () => {
    it("returns healthy when db check passes", async () => {
      const res = await request(app).get("/api/health/");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("healthy");
      expect(res.body.cached).toBe(false);
    });

    // 第 6 輪審查 BQ：背景服務初始化失敗反映在 degraded，但仍回 200
    //（deploy.sh 只看 r.ok），且不洩漏元件名稱或錯誤細節。
    // QA/QB：有未套用 migration 時 health 回 503，部署回滾不假成功
    it("returns 503 when migrations are pending (QA)", async () => {
      const guard = jest.requireMock("../../../utils/migration-guard") as {
        getPendingMigrations: jest.Mock;
      };
      guard.getPendingMigrations.mockResolvedValueOnce(["20261221204600_x"]);
      const res = await request(app).get("/api/health/");
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toContain("20261221204600");
    });

    it("reports degraded=false when all background services initialized", async () => {
      const res = await request(app).get("/api/health/");
      expect(res.status).toBe(200);
      expect(res.body.degraded).toBe(false);
    });

    it("reports degraded=true with 200 when a background service failed to initialize", async () => {
      markStartupFailure("twitch");
      const res = await request(app).get("/api/health/");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("healthy");
      expect(res.body.degraded).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain("twitch");
    });

    it("clears degraded once the component later initializes successfully", async () => {
      markStartupFailure("eventsub");
      markStartupSuccess("eventsub");
      const res = await request(app).get("/api/health/");
      expect(res.body.degraded).toBe(false);
    });

    // 第 6 輪審查 CN：production 下聊天監聽停用（如未設 TWITCH_CHAT_BOT_STREAMER_ID）
    // 或斷線要即時反映 degraded；開發環境未設 bot 不誤報。
    describe("chat listener availability (CN)", () => {
      const originalNodeEnv = process.env.NODE_ENV;
      const getChatMock = () =>
        (
          jest.requireMock("../../../services/twitch-chat.service") as {
            twurpleChatService: { isUnavailable: jest.Mock };
          }
        ).twurpleChatService.isUnavailable;

      afterEach(() => {
        process.env.NODE_ENV = originalNodeEnv;
        getChatMock().mockReturnValue(false);
      });

      it("reports degraded=true in production when chat bot is not configured", async () => {
        process.env.NODE_ENV = "production";
        getChatMock().mockReturnValue(true);
        const res = await request(app).get("/api/health/");
        expect(res.status).toBe(200);
        expect(res.body.degraded).toBe(true);
      });

      it("does not report degraded in development when chat bot is not configured", async () => {
        process.env.NODE_ENV = "development";
        getChatMock().mockReturnValue(true);
        const res = await request(app).get("/api/health/");
        expect(res.body.degraded).toBe(false);
      });

      it("reports degraded=false in production once chat is connected", async () => {
        process.env.NODE_ENV = "production";
        getChatMock().mockReturnValue(false);
        const res = await request(app).get("/api/health/");
        expect(res.body.degraded).toBe(false);
      });
    });

    it("returns 503 unhealthy when db check fails (cache expired)", async () => {
      // Advance Date.now() by 60s to bypass the 30s module-level cache
      const origNow = Date.now;
      jest.spyOn(Date, "now").mockReturnValue(origNow() + 60 * 1000);
      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("DB down"));
      const res = await request(app).get("/api/health/");
      jest.spyOn(Date, "now").mockRestore();
      expect(res.status).toBe(503);
      expect(res.body.status).toBe("unhealthy");
    });

    it("returns fallback message when db check rejects with non-Error", async () => {
      const origNow = Date.now;
      jest.spyOn(Date, "now").mockReturnValue(origNow() + 60 * 1000);
      (prisma.$queryRaw as jest.Mock).mockRejectedValue("db fail");
      const res = await request(app).get("/api/health/");
      jest.spyOn(Date, "now").mockRestore();
      expect(res.status).toBe(503);
      expect(res.body.error).toBe("Database connection failed");
      expect(res.body.code).toBe("SERVICE_UNAVAILABLE");
    });

    it("returns timeout error when db check hangs", async () => {
      jest.useFakeTimers();
      const origNow = Date.now;
      jest.spyOn(Date, "now").mockReturnValue(origNow() + 60 * 1000);
      (prisma.$queryRaw as jest.Mock).mockImplementation(() => new Promise(() => undefined));

      const rootLayer = (
        healthRoutes as unknown as {
          stack: Array<{
            route?: { path?: string; stack?: Array<{ handle: (...args: any[]) => any }> };
          }>;
        }
      ).stack.find((layer) => layer.route?.path === "/");
      const handler = rootLayer?.route?.stack?.[0]?.handle as
        ((req: Request, res: Response) => Promise<void>) | undefined;

      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      } as unknown as Response;

      const pending = handler?.({} as Request, res);
      await jest.advanceTimersByTimeAsync(5000);
      await pending;

      jest.spyOn(Date, "now").mockRestore();
      jest.useRealTimers();

      expect(res.status as jest.Mock).toHaveBeenCalledWith(503);
      // 第 2 輪審查 L1：不回傳 error.message，固定回 Database connection failed。
      expect(res.json as jest.Mock).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "unhealthy",
          error: "Database connection failed",
          code: "SERVICE_UNAVAILABLE",
        })
      );
    });

    // PR：DB 先完成時逾時計時器須被清掉（PQ 防回歸）
    it("clears DB check timeout timer when check succeeds first", async () => {
      jest.useFakeTimers();
      const origNow = Date.now;
      jest.spyOn(Date, "now").mockReturnValue(origNow() + 60 * 1000);
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ "?column?": 1 }]);
      const rootLayer = (
        healthRoutes as unknown as {
          stack: Array<{
            route?: { path?: string; stack?: Array<{ handle: (...args: any[]) => any }> };
          }>;
        }
      ).stack.find((layer) => layer.route?.path === "/");
      const handler = rootLayer?.route?.stack?.[0]?.handle as
        ((req: Request, res: Response) => Promise<void>) | undefined;
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      } as unknown as Response;
      await handler?.({} as Request, res);
      expect(jest.getTimerCount()).toBe(0);
      jest.spyOn(Date, "now").mockRestore();
      jest.useRealTimers();
    });

    // 第 6 輪審查 JO（JJ regression）：失敗快取 5 秒內不打 DB
    it("caches failure for 5s without hitting DB again (JJ)", async () => {
      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("DB down"));
      const first = await request(app).get("/api/health/");
      expect(first.status).toBe(503);
      (prisma.$queryRaw as jest.Mock).mockClear();

      const second = await request(app).get("/api/health/");
      expect(second.status).toBe(503);
      expect(second.body.cached).toBe(true);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    // 第 6 輪審查 JO（JJ regression）：併發請求 single-flight
    // ZA：原走 HTTP + 固定等 50ms 再 resolve，負載下請求未進 handler 時
    // resolveQuery 還是空函式、查詢永不完成而逾時 503（全套整合驗證實測），
    // 且晚到請求命中成功快取也會空過。改同步直呼 handler 三次（比照上方
    // timer 測試取 stack handler），resolve 前先斷言只打一次 DB。
    it("concurrent health checks share one DB query (JJ)", async () => {
      let resolveQuery: (v: unknown) => void = () => undefined;
      (prisma.$queryRaw as jest.Mock).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveQuery = resolve;
          })
      );
      const rootLayer = (
        healthRoutes as unknown as {
          stack: Array<{
            route?: { path?: string; stack?: Array<{ handle: (...args: any[]) => any }> };
          }>;
        }
      ).stack.find((layer) => layer.route?.path === "/");
      const handler = rootLayer?.route?.stack?.[0]?.handle as
        ((req: Request, res: Response) => Promise<void>) | undefined;
      expect(handler).toBeDefined();

      const responses = [0, 1, 2].map(() => ({
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      }));
      const pending = responses.map((res) => handler?.({} as Request, res as unknown as Response));
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      resolveQuery([{ "1": 1 }]);
      await Promise.all(pending);

      for (const res of responses) {
        expect(res.status).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ cached: false }));
      }
    });
  });

  // AAC：抽 health.service 前先鎖快取戳記語意（既有測試每次重置狀態、
  // 從未斷言成功快取 cached:true，戳記寫錯/快取無限長/finally 不清
  // inFlight 都抓不到）。成功戳記=檢查開始時刻、失敗戳記=失敗當下時刻，
  // 兩者不可互換：DB 卡 4 秒才失敗時用開始時刻會讓失敗快取一寫入就過期。
  describe("db check cache semantics (AAC)", () => {
    it("success cache stamps check start time and expires after 30s", async () => {
      let nowMs = 1_700_000_000_000;
      const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => nowMs);
      try {
        (prisma.$queryRaw as jest.Mock).mockImplementation(() => {
          nowMs += 4000; // 查詢花了 4 秒
          return Promise.resolve([{ "1": 1 }]);
        });
        const first = await request(app).get("/api/health/");
        expect(first.status).toBe(200);
        expect(first.body.cached).toBe(false);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);

        nowMs = 1_700_000_000_000 + 29_999;
        const cached = await request(app).get("/api/health/");
        expect(cached.status).toBe(200);
        expect(cached.body.cached).toBe(true);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);

        // 開始時刻 +30 秒整快取過期，必須真的重查（戳記若誤用完成
        // 時刻，此時只過 26 秒仍會回 cached:true；inFlight 若未清，
        // 會重用舊的成功 promise 回 200）
        (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("DB down"));
        nowMs = 1_700_000_000_000 + 30_000;
        const expired = await request(app).get("/api/health/");
        expect(expired.status).toBe(503);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("failure cache stamps failure time, expires after 5s, logs once", async () => {
      let nowMs = 1_700_000_000_000;
      const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => nowMs);
      const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => undefined);
      try {
        const dbError = new Error("DB down");
        (prisma.$queryRaw as jest.Mock).mockImplementation(() => {
          nowMs += 4000; // 卡 4 秒才失敗
          return Promise.reject(dbError);
        });
        const first = await request(app).get("/api/health/");
        expect(first.status).toBe(503);
        expect(first.body.cached).toBeUndefined();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith("Health", "基本健康檢查失敗", dbError);

        // 失敗時刻 +4999：仍在失敗快取內，不打 DB、不重複記 log
        // （戳記若誤用開始時刻，此時已過 8999ms 會重查）
        nowMs = 1_700_000_000_000 + 4000 + 4999;
        const cached = await request(app).get("/api/health/");
        expect(cached.status).toBe(503);
        expect(cached.body.cached).toBe(true);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledTimes(1);

        // 失敗時刻 +5000 整快取過期，DB 恢復就回 200（快取非無限長、
        // inFlight 已清）
        (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ "1": 1 }]);
        nowMs = 1_700_000_000_000 + 4000 + 5000;
        const recovered = await request(app).get("/api/health/");
        expect(recovered.status).toBe(200);
        expect(recovered.body.cached).toBe(false);
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
        expect(errorSpy).toHaveBeenCalledTimes(1);
      } finally {
        nowSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it("detailed bypasses success cache and does not overwrite it", async () => {
      const first = await request(app).get("/api/health/");
      expect(first.status).toBe(200);
      expect(first.body.cached).toBe(false);

      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("DB down"));
      const detailed = await request(app).get("/api/health/detailed");
      expect(detailed.status).toBe(200);
      expect(detailed.body.components.database.status).toBe("unhealthy");
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);

      // detailed 失敗不得污染公開探針的成功快取
      const after = await request(app).get("/api/health/");
      expect(after.status).toBe(200);
      expect(after.body.cached).toBe(true);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it("detailed bypasses failure cache and does not clear it", async () => {
      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("DB down"));
      const first = await request(app).get("/api/health/");
      expect(first.status).toBe(503);

      (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ "1": 1 }]);
      const detailed = await request(app).get("/api/health/detailed");
      expect(detailed.status).toBe(200);
      expect(detailed.body.components.database.status).toBe("healthy");
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);

      // detailed 成功不得清掉公開探針的失敗快取
      const after = await request(app).get("/api/health/");
      expect(after.status).toBe(503);
      expect(after.body.cached).toBe(true);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });
  });

  // ====================================================
  // GET /detailed
  // ====================================================
  describe("GET /detailed", () => {
    it("returns overall healthy status", async () => {
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("healthy");
      expect(res.body.components).toHaveProperty("database");
      expect(res.body.components).toHaveProperty("twitchChat");
    });

    it("lists failed startup components for admins (BQ)", async () => {
      // 第 6 輪審查 DJ N1："tokenManagement" 元件已移除，改用 eventsub
      markStartupFailure("eventsub");
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(200);
      expect(res.body.components.startup).toEqual({
        status: "degraded",
        failedComponents: ["eventsub"],
      });
    });

    it("returns overall unhealthy when db fails", async () => {
      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("DB fail"));
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(200);
      expect(res.body.components.database.status).toBe("unhealthy");
      expect(res.body.status).toBe("unhealthy");
    });

    // ZW：detailed 重用 runDbCheck，未套用 migration 與公開
    // /api/health（503）說法一致，不再顯示 database healthy
    it("returns database unhealthy when migrations are pending (ZW)", async () => {
      const guard = jest.requireMock("../../../utils/migration-guard") as {
        getPendingMigrations: jest.Mock;
      };
      guard.getPendingMigrations.mockResolvedValueOnce(["20261221204600_x"]);
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(200);
      expect(res.body.components.database.status).toBe("unhealthy");
      expect(res.body.status).toBe("unhealthy");
      expect(JSON.stringify(res.body)).not.toContain("20261221204600");
    });

    // ZW：DB 查詢永不返回時 detailed 5 秒逾時回 unhealthy，不再卡死
    it("returns database unhealthy when db check hangs (ZW)", async () => {
      jest.useFakeTimers();
      try {
        (prisma.$queryRaw as jest.Mock).mockImplementation(() => new Promise(() => undefined));
        const layer = (
          healthRoutes as unknown as {
            stack: Array<{
              route?: { path?: string; stack?: Array<{ handle: (...args: any[]) => any }> };
            }>;
          }
        ).stack.find((l) => l.route?.path === "/detailed");
        // stack 最後一個才是 handler（前面是 requireAuth/requireAdmin/noCache）
        // AAB：不用 .at(-1)（tsconfig.test 的 lib 不含 ES2022），比照 ZA
        const stack = layer?.route?.stack;
        const handler = stack?.[stack.length - 1]?.handle as
          ((req: Request, res: Response) => Promise<void>) | undefined;
        const res = {
          status: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
        } as unknown as Response;

        const pending = handler?.({} as Request, res);
        await jest.advanceTimersByTimeAsync(5000);
        await pending;

        expect(res.json as jest.Mock).toHaveBeenCalledWith(
          expect.objectContaining({
            status: "unhealthy",
            components: expect.objectContaining({
              database: { status: "unhealthy" },
            }),
          })
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it("returns degraded when listener is degraded", async () => {
      (chatListenerManager.getHealthStatus as jest.Mock).mockReturnValue({ status: "degraded" });
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("degraded");
    });

    it("returns unhealthy when listener is unhealthy", async () => {
      (chatListenerManager.getHealthStatus as jest.Mock).mockReturnValue({ status: "unhealthy" });
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("unhealthy");
    });

    it("returns memory warning high and disconnected chat branch", async () => {
      // WI（ARC-7）：門檻改走 resolveHeapThresholdsMB，測試以 env 指定
      process.env.MEMORY_WARNING_MB = "300";
      process.env.MEMORY_CRITICAL_MB = "400";
      const memorySpy = jest.spyOn(process, "memoryUsage").mockReturnValue({
        rss: 700 * 1024 * 1024,
        heapTotal: 500 * 1024 * 1024,
        heapUsed: 450 * 1024 * 1024,
        external: 10 * 1024 * 1024,
        arrayBuffers: 0,
      });
      const { twurpleChatService } = jest.requireMock("../../../services/twitch-chat.service") as {
        twurpleChatService: { getStatus: jest.Mock };
      };
      twurpleChatService.getStatus.mockReturnValueOnce({ connected: false, channelCount: 0 });

      const res = await request(app).get("/api/health/detailed");
      memorySpy.mockRestore();
      expect(res.status).toBe(200);
      expect(res.body.components.twitchChat.status).toBe("unhealthy");
      expect(res.body.system.memory.warning).toBe("high");
      delete process.env.MEMORY_WARNING_MB;
      delete process.env.MEMORY_CRITICAL_MB;
    });

    it("returns memory warning medium and default env branch", async () => {
      process.env.MEMORY_WARNING_MB = "300";
      process.env.MEMORY_CRITICAL_MB = "400";
      const memorySpy = jest.spyOn(process, "memoryUsage").mockReturnValue({
        rss: 500 * 1024 * 1024,
        heapTotal: 400 * 1024 * 1024,
        heapUsed: 350 * 1024 * 1024,
        external: 10 * 1024 * 1024,
        arrayBuffers: 0,
      });
      const originalNodeEnv = process.env.NODE_ENV;
      delete process.env.NODE_ENV;

      const res = await request(app).get("/api/health/detailed");

      process.env.NODE_ENV = originalNodeEnv;
      memorySpy.mockRestore();
      expect(res.status).toBe(200);
      expect(res.body.system.memory.warning).toBe("medium");
      delete process.env.MEMORY_WARNING_MB;
      delete process.env.MEMORY_CRITICAL_MB;
      expect(res.body.system.env).toBe("development");
    });

    it("returns 500 on unexpected error", async () => {
      (chatListenerManager.getStats as jest.Mock).mockImplementation(() => {
        throw new Error("crash");
      });
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(500);
      expect(res.body.status).toBe("error");
    });

    it("does not leak error message when detailed route throws (VU ERR-3)", async () => {
      (chatListenerManager.getStats as jest.Mock).mockImplementation(() => {
        throw new Error("db.internal:5432 secret");
      });
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(500);
      expect(res.body.error).toBe("Internal Server Error");
      expect(res.body.code).toBe("INTERNAL_ERROR");
      expect(JSON.stringify(res.body)).not.toContain("db.internal");
    });

    it("includes job status in detailed components (VU ERR-2)", async () => {
      resetJobStatusForTests();
      recordJobRun("sync-videos", { succeeded: 0, failed: 3 });
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(200);
      // job failure 降整體 degraded
      expect(res.body.status).toBe("degraded");
      expect(res.body.components.jobs.status).toBe("degraded");
      const run = res.body.components.jobs.runs.find(
        (j: { jobName: string }) => j.jobName === "sync-videos"
      );
      expect(run.lastOutcome).toBe("failure");
      expect(run.lastFailed).toBe(3);
      // 未跑過的 job 顯示 unknown，不假裝 healthy
      const unknown = res.body.components.jobs.runs.find(
        (j: { jobName: string }) => j.jobName === "channel-stats-sync"
      );
      expect(unknown.lastOutcome).toBe("unknown");
      // WV/ZF/ZL：15 個 job 全列出，每日 job 未跑過顯示 unknown
      expect(res.body.components.jobs.runs).toHaveLength(15);
      const daily = res.body.components.jobs.runs.find(
        (j: { jobName: string }) => j.jobName === "data-retention"
      );
      expect(daily.lastOutcome).toBe("unknown");
      expect(Array.isArray(res.body.components.jobs.circuitBreaker)).toBe(true);
      resetJobStatusForTests();
    });

    it("unknown jobs do not degrade overall health (WV ERR-2)", async () => {
      resetJobStatusForTests();
      const res = await request(app).get("/api/health/detailed");
      expect(res.status).toBe(200);
      expect(res.body.components.jobs.status).toBe("unknown");
      expect(res.body.status).toBe("healthy");
    });
  });

  // ====================================================
  // GET /listeners
  // ====================================================
  describe("GET /listeners", () => {
    it("returns listener health and channel list", async () => {
      const res = await request(app).get("/api/health/listeners");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("channels");
      expect(res.body.channels[0].name).toBe("testchan");
    });
  });

  // ====================================================
  // GET /distributed
  // ====================================================
  describe("GET /distributed", () => {
    it("returns distributed coordinator status", async () => {
      const { distributedCoordinator } = jest.requireMock(
        "../../../services/distributed-coordinator"
      ) as {
        distributedCoordinator: {
          getChannelLocks: jest.Mock;
        };
      };
      process.env.ENABLE_DISTRIBUTED_MODE = "true";
      distributedCoordinator.getChannelLocks.mockResolvedValueOnce([
        {
          channelId: "chan1",
          instanceId: "inst-1",
          acquiredAt: new Date("2026-01-01T00:00:00Z"),
          lastHeartbeat: new Date("2026-01-01T00:00:30Z"),
        },
      ]);

      const res = await request(app).get("/api/health/distributed");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("currentInstance");
      expect(res.body.currentInstance.id).toBe("inst-1");
      expect(res.body.enabled).toBe(true);
      expect(res.body.channelLocks[0].channelId).toBe("chan1");
    });

    // ZW：查詢失敗/逾時回 500 明確呈現，不以空陣列假裝沒有
    // 實例/鎖；不洩漏 DB 主機訊息；循序查詢第一支失敗不送第二支
    it("returns 500 without leaking details when instance query fails (ZW)", async () => {
      const { distributedCoordinator } = jest.requireMock(
        "../../../services/distributed-coordinator"
      ) as {
        distributedCoordinator: {
          getAllInstances: jest.Mock;
          getChannelLocks: jest.Mock;
        };
      };
      distributedCoordinator.getAllInstances.mockRejectedValueOnce(
        new Error("connect db.internal:5432 secret")
      );

      const res = await request(app).get("/api/health/distributed");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Internal Server Error", code: "INTERNAL_ERROR" });
      expect(JSON.stringify(res.body)).not.toContain("db.internal");
      expect(distributedCoordinator.getChannelLocks).not.toHaveBeenCalled();
    });

    it("returns 500 when channel lock query fails (ZW)", async () => {
      const { distributedCoordinator } = jest.requireMock(
        "../../../services/distributed-coordinator"
      ) as {
        distributedCoordinator: {
          getChannelLocks: jest.Mock;
        };
      };
      distributedCoordinator.getChannelLocks.mockRejectedValueOnce(
        new Error("getChannelLocks timed out")
      );

      const res = await request(app).get("/api/health/distributed");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Internal Server Error", code: "INTERNAL_ERROR" });
    });
  });
});
