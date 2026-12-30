import type { PartialWithUndefined } from "../../../utils/omit-undefined";
import { assignPrivate, spyOnPrivate } from "../../../../test-helpers/private-access";
import type { Response } from "express";
import type { AuthRequest } from "../../auth/auth.middleware";

// --- Mocks must be declared before imports ---
jest.mock("../revenue.service", () => ({
  revenueService: {
    getRevenueOverview: jest.fn(),
    getSubscriptionStats: jest.fn(),
    getBitsStats: jest.fn(),
    getTopSupporters: jest.fn(),
    syncTwitchSubscriptions: jest.fn(),
    syncSubscriptionSnapshot: jest.fn(),
    prewarmRevenueCache: jest.fn(),
  },
}));

jest.mock("pdfkit", () => {
  const ctor = jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    pipe: jest.fn(),
    fontSize: jest.fn().mockReturnThis(),
    font: jest.fn().mockReturnThis(),
    text: jest.fn().mockReturnThis(),
    addPage: jest.fn().mockReturnThis(),
    end: jest.fn(),
    moveDown: jest.fn().mockReturnThis(),
    moveTo: jest.fn().mockReturnThis(),
    lineTo: jest.fn().mockReturnThis(),
    stroke: jest.fn().mockReturnThis(),
    y: 100,
  }));

  return {
    __esModule: true,
    default: ctor,
  };
});

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    delete: jest.fn(),
    get: jest.fn(),
    set: jest.fn(),
    deleteRevenueCache: jest.fn().mockResolvedValue(undefined),
    getOrSetWithTags: jest.fn(),
  },
}));

jest.mock("../../../db/prisma", () => ({
  prisma: {
    twitchToken: { findFirst: jest.fn() },
    twitchEventSub: { findMany: jest.fn() },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
  },
}));

jest.mock("../../../config/revenue.config", () => ({
  SYNC_TIMEOUT_MS: 30000,
  PDF_EXPORT: {
    FONT_SIZE: { TITLE: 18, HEADER: 14, BODY: 12 },
    MAX_DAYS: 90,
    MAX_RECORDS_PER_TABLE: 10,
  },
  QUERY_LIMITS: {
    DEFAULT_DAYS: 30,
    MIN_DAYS: 7,
    MAX_DAYS: 365,
    DEFAULT_LIMIT: 10,
    MIN_LIMIT: 1,
    MAX_LIMIT: 100,
  },
  BITS_TO_USD_RATE: 0.01,
}));

jest.mock("../../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// Import after mocks are set up
import { revenueController, type RevenueController } from "../revenue.controller";
import { revenueService } from "../revenue.service";
import { cacheManager } from "../../../utils/cache-manager";
import { prisma } from "../../../db/prisma";
import { logger } from "../../../utils/logger";
import PDFDocument from "pdfkit";
import { TimeoutError } from "../../../utils/timeout.utils";
import type { RevenueOverview } from "../revenue.types";

// --- Helpers ---
function makeReq(overrides: PartialWithUndefined<AuthRequest> = {}): AuthRequest {
  return {
    user: { streamerId: "streamer1", viewerId: "v1", role: "streamer" },
    query: {},
    body: {},
    cookies: {},
    ...overrides,
  } as unknown as AuthRequest;
}

function makeRes() {
  const res = {
    status: jest.fn(),
    json: jest.fn(),
    setHeader: jest.fn(),
    removeHeader: jest.fn(),
    headersSent: false,
    send: jest.fn(),
    write: jest.fn(),
    end: jest.fn(),
  } as unknown as Response;
  (res.status as jest.Mock).mockReturnValue(res);
  return res;
}

// 全 0 總覽共用一份並標型別：總覽新增必填欄位時 tsc 直接抓到，
// 不靠各測試手寫 literal 同步。無快照時訂閱折算為 null、總額僅 Bits。
const zeroOverview: RevenueOverview = {
  subscriptions: {
    hasSnapshot: false,
    current: 0,
    estimatedMonthlyRevenue: 0,
    tier1: 0,
    tier2: 0,
    tier3: 0,
  },
  bits: { totalBits: 0, estimatedRevenue: 0, eventCount: 0 },
  totalEstimatedRevenue: 0,
  monthToDate: {
    startDate: "2025-01-01",
    endDate: "2025-01-07",
    days: 7,
    snapshotDays: 0,
    subscriptionRevenue: null,
    totalRevenue: 0,
  },
};

// --- Tests ---
describe("RevenueController", () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  describe("getOverview", () => {
    it("returns service result on success", async () => {
      const mockData: RevenueOverview = {
        subscriptions: {
          hasSnapshot: true,
          current: 10,
          estimatedMonthlyRevenue: 50,
          tier1: 8,
          tier2: 2,
          tier3: 0,
        },
        bits: { totalBits: 1000, estimatedRevenue: 10, eventCount: 5 },
        totalEstimatedRevenue: 60,
        monthToDate: {
          startDate: "2025-01-01",
          endDate: "2025-01-30",
          days: 30,
          snapshotDays: 1,
          subscriptionRevenue: 50,
          totalRevenue: 60,
        },
      };
      (revenueService.getRevenueOverview as jest.Mock).mockResolvedValue(mockData);

      const req = makeReq();
      const res = makeRes();
      await revenueController.getOverview(req, res);

      expect(revenueService.getRevenueOverview).toHaveBeenCalledWith("streamer1");
      expect(res.json).toHaveBeenCalledWith(mockData);
    });

    it("returns 500 on service error", async () => {
      (revenueService.getRevenueOverview as jest.Mock).mockRejectedValue(new Error("DB error"));

      const req = makeReq();
      const res = makeRes();
      await revenueController.getOverview(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: "Failed to get revenue overview", code: "INTERNAL_ERROR" })
      );
    });

    // 逾時回 504 + QUERY_TIMEOUT，不再回 200 + 假 0
    it("returns 504 QUERY_TIMEOUT when service takes too long", async () => {
      jest.useFakeTimers();
      (revenueService.getRevenueOverview as jest.Mock).mockImplementation(
        () => new Promise(() => {}) // never resolves
      );

      const req = makeReq();
      const res = makeRes();
      const p = revenueController.getOverview(req, res);

      jest.advanceTimersByTime(26000);
      await jest.runAllTimersAsync();
      await p;
      jest.useRealTimers();

      expect(res.status).toHaveBeenCalledWith(504);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: "QUERY_TIMEOUT", error: expect.any(String) })
      );
      expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ _timeout: true }));
    });

    it("returns 500 when streamerId is missing from req.user", async () => {
      const req = makeReq({ user: undefined });
      const res = makeRes();
      await revenueController.getOverview(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: "Failed to get revenue overview", code: "INTERNAL_ERROR" })
      );
    });

    it("handles undefined timer id in getOverview finally branch", async () => {
      const setTimeoutSpy = jest
        .spyOn(global, "setTimeout")
        .mockReturnValue(undefined as unknown as NodeJS.Timeout);
      (revenueService.getRevenueOverview as jest.Mock).mockResolvedValue({ ok: true });

      const req = makeReq();
      const res = makeRes();
      await revenueController.getOverview(req, res);

      expect(res.json).toHaveBeenCalledWith({ ok: true });
      setTimeoutSpy.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  describe("getSubscriptionStats", () => {
    it("returns service result with default days=30", async () => {
      const mockStats = [
        {
          date: "2025-01-01",
          tier1Count: 5,
          tier2Count: 1,
          tier3Count: 0,
          totalSubscribers: 6,
          estimatedRevenue: 30,
        },
      ];
      (revenueService.getSubscriptionStats as jest.Mock).mockResolvedValue(mockStats);

      const req = makeReq();
      const res = makeRes();
      await revenueController.getSubscriptionStats(req, res);

      expect(revenueService.getSubscriptionStats).toHaveBeenCalledWith("streamer1", 30);
      expect(res.json).toHaveBeenCalledWith(mockStats);
    });

    it("returns service result with custom days from query param", async () => {
      const mockStats = [
        {
          date: "2025-01-01",
          tier1Count: 3,
          tier2Count: 0,
          tier3Count: 0,
          totalSubscribers: 3,
          estimatedRevenue: 15,
        },
      ];
      (revenueService.getSubscriptionStats as jest.Mock).mockResolvedValue(mockStats);

      const req = makeReq({ query: { days: "60" } });
      const res = makeRes();
      await revenueController.getSubscriptionStats(req, res);

      expect(revenueService.getSubscriptionStats).toHaveBeenCalledWith("streamer1", 60);
      expect(res.json).toHaveBeenCalledWith(mockStats);
    });

    it("returns 504 QUERY_TIMEOUT on timeout", async () => {
      jest.useFakeTimers();
      (revenueService.getSubscriptionStats as jest.Mock).mockImplementation(
        () => new Promise(() => {}) // never resolves
      );

      const req = makeReq();
      const res = makeRes();
      const p = revenueController.getSubscriptionStats(req, res);

      jest.advanceTimersByTime(26000);
      await jest.runAllTimersAsync();
      await p;
      jest.useRealTimers();

      expect(res.status).toHaveBeenCalledWith(504);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "QUERY_TIMEOUT" }));
      expect(res.json).not.toHaveBeenCalledWith([]);
    });

    it("returns 500 on service error", async () => {
      (revenueService.getSubscriptionStats as jest.Mock).mockRejectedValue(new Error("DB error"));

      const req = makeReq();
      const res = makeRes();
      await revenueController.getSubscriptionStats(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: "Failed to get subscription stats",
          code: "INTERNAL_ERROR",
        })
      );
    });

    it("handles undefined timer id in getSubscriptionStats finally branch", async () => {
      const setTimeoutSpy = jest
        .spyOn(global, "setTimeout")
        .mockReturnValue(undefined as unknown as NodeJS.Timeout);
      (revenueService.getSubscriptionStats as jest.Mock).mockResolvedValue([{ ok: true }]);

      const req = makeReq();
      const res = makeRes();
      await revenueController.getSubscriptionStats(req, res);

      expect(res.json).toHaveBeenCalledWith([{ ok: true }]);
      setTimeoutSpy.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  describe("getBitsStats", () => {
    it("returns service result", async () => {
      const mockStats = [
        { date: "2025-01-01", totalBits: 500, estimatedRevenue: 5, eventCount: 3 },
      ];
      (revenueService.getBitsStats as jest.Mock).mockResolvedValue(mockStats);

      const req = makeReq();
      const res = makeRes();
      await revenueController.getBitsStats(req, res);

      expect(revenueService.getBitsStats).toHaveBeenCalledWith("streamer1", 30);
      expect(res.json).toHaveBeenCalledWith(mockStats);
    });

    it("returns 504 QUERY_TIMEOUT on timeout", async () => {
      jest.useFakeTimers();
      (revenueService.getBitsStats as jest.Mock).mockImplementation(
        () => new Promise(() => {}) // never resolves
      );

      const req = makeReq();
      const res = makeRes();
      const p = revenueController.getBitsStats(req, res);

      jest.advanceTimersByTime(26000);
      await jest.runAllTimersAsync();
      await p;
      jest.useRealTimers();

      expect(res.status).toHaveBeenCalledWith(504);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "QUERY_TIMEOUT" }));
      expect(res.json).not.toHaveBeenCalledWith([]);
    });

    it("handles undefined timer id in getBitsStats finally branch", async () => {
      const setTimeoutSpy = jest
        .spyOn(global, "setTimeout")
        .mockReturnValue(undefined as unknown as NodeJS.Timeout);
      (revenueService.getBitsStats as jest.Mock).mockResolvedValue([{ ok: true }]);

      const req = makeReq();
      const res = makeRes();
      await revenueController.getBitsStats(req, res);

      expect(res.json).toHaveBeenCalledWith([{ ok: true }]);
      setTimeoutSpy.mockRestore();
    });

    it("returns 500 on service error", async () => {
      (revenueService.getBitsStats as jest.Mock).mockRejectedValue(new Error("DB error"));

      const req = makeReq();
      const res = makeRes();
      await revenueController.getBitsStats(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: "Failed to get bits stats", code: "INTERNAL_ERROR" })
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("getTopSupporters", () => {
    it("returns service result with default limit", async () => {
      const mockSupporters = [{ userName: "user1", totalBits: 1000, eventCount: 5 }];
      (revenueService.getTopSupporters as jest.Mock).mockResolvedValue(mockSupporters);

      const req = makeReq();
      const res = makeRes();
      await revenueController.getTopSupporters(req, res);

      expect(revenueService.getTopSupporters).toHaveBeenCalledWith("streamer1", 10, 30);
      expect(res.json).toHaveBeenCalledWith(mockSupporters);
    });

    it("returns service result with custom limit query param", async () => {
      const mockSupporters = [
        { userName: "user1", totalBits: 1000, eventCount: 5 },
        { userName: "user2", totalBits: 800, eventCount: 3 },
        { userName: "user3", totalBits: 600, eventCount: 2 },
      ];
      (revenueService.getTopSupporters as jest.Mock).mockResolvedValue(mockSupporters);

      const req = makeReq({ query: { limit: "3", days: "7" } });
      const res = makeRes();
      await revenueController.getTopSupporters(req, res);

      expect(revenueService.getTopSupporters).toHaveBeenCalledWith("streamer1", 3, 7);
      expect(res.json).toHaveBeenCalledWith(mockSupporters);
    });

    it("returns 500 on service error", async () => {
      (revenueService.getTopSupporters as jest.Mock).mockRejectedValue(new Error("DB error"));

      const req = makeReq();
      const res = makeRes();
      await revenueController.getTopSupporters(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: "Failed to get top supporters", code: "INTERNAL_ERROR" })
      );
    });

    // 外層 25 秒上限（service 內無逾時）。24,999ms 不回應、
    // 25,000ms 回 504；晚到 resolve/reject 不得二次回應。拿掉外層
    // 或改長 QUERY_TIMEOUT_MS 本測試即紅（不等 jest 逾時）。
    it.each(["resolve", "reject"] as const)(
      "returns 504 at exactly 25s when top supporters query hangs (late %s ignored)",
      async (late) => {
        jest.useFakeTimers();
        try {
          let settle!: (v: never) => void;
          const deferred = new Promise<never>((resolve, reject) => {
            settle = late === "resolve" ? resolve : reject;
          });
          (revenueService.getTopSupporters as jest.Mock).mockReturnValue(deferred);
          const req = makeReq();
          const res = makeRes();

          const p = revenueController.getTopSupporters(req, res);
          await jest.advanceTimersByTimeAsync(24_999);
          expect(res.status).not.toHaveBeenCalled();
          expect(res.json).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(1);
          expect(res.status).toHaveBeenCalledWith(504);
          expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "QUERY_TIMEOUT" }));
          await p;
          expect(jest.getTimerCount()).toBe(0);

          settle((late === "resolve" ? [] : new Error("late failure")) as never);
          await jest.advanceTimersByTimeAsync(0);
          expect(res.json).toHaveBeenCalledTimes(1);
        } finally {
          jest.useRealTimers();
          (revenueService.getTopSupporters as jest.Mock).mockReset();
        }
      }
    );
  });

  // -------------------------------------------------------------------------
  describe("syncSubscriptions", () => {
    it("returns success response and clears cache", async () => {
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockResolvedValue(undefined);

      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);

      expect(revenueService.syncSubscriptionSnapshot).toHaveBeenCalledWith("streamer1");
      expect(cacheManager.deleteRevenueCache).toHaveBeenCalledWith("streamer1");
      expect(revenueService.prewarmRevenueCache).toHaveBeenCalledWith("streamer1");
      expect(res.json).toHaveBeenCalledWith({ success: true, message: "Subscription data synced" });
    });

    it("returns 504 when sync times out", async () => {
      jest.useFakeTimers();
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockImplementation(
        () => new Promise(() => {})
      );

      const req = makeReq();
      const res = makeRes();
      const pending = revenueController.syncSubscriptions(req, res);

      jest.advanceTimersByTime(31_000);
      await jest.runAllTimersAsync();
      await pending;
      jest.useRealTimers();

      expect(res.status).toHaveBeenCalledWith(504);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: "Sync timeout - try again later",
          code: "GATEWAY_TIMEOUT",
        })
      );
    });

    // service 逾時丟 TimeoutError（訊息帶後綴）也要回 504
    it("returns 504 when service throws TimeoutError with SYNC_TIMEOUT message", async () => {
      const { TimeoutError } = await import("../../../utils/timeout.utils");
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(
        new TimeoutError(
          "SYNC_TIMEOUT: Subscription sync exceeded time limit. Retrieved 100 subscriptions before timeout.",
          60000
        )
      );
      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);
      expect(res.status).toHaveBeenCalledWith(504);
    });

    // 分頁 TimeoutError 也回 504
    it("returns 504 when sync throws TimeoutError (PB)", async () => {
      const { TimeoutError } = await import("../../../utils/timeout.utils");
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(
        new TimeoutError("Revenue getSubscriptions page timed out", 15000)
      );
      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);
      expect(res.status).toHaveBeenCalledWith(504);
    });

    // 逾時回 504 後背景同步完成，要再清一次快取
    it("clears cache again when background sync finishes after 504 (KI)", async () => {
      jest.useFakeTimers();
      let resolveSync: () => void = () => {};
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveSync = resolve;
          })
      );

      const req = makeReq();
      const res = makeRes();
      const pending = revenueController.syncSubscriptions(req, res);
      jest.advanceTimersByTime(31_000);
      await jest.runAllTimersAsync();
      await pending;
      expect(res.status).toHaveBeenCalledWith(504);
      // 504 的 catch 已同步清一次
      expect(cacheManager.deleteRevenueCache).toHaveBeenCalledTimes(1);

      resolveSync();
      await Promise.resolve();
      await Promise.resolve();
      jest.useRealTimers();

      expect(cacheManager.deleteRevenueCache).toHaveBeenCalledTimes(2);
      expect(cacheManager.deleteRevenueCache).toHaveBeenCalledWith("streamer1");
    });

    it("does not clear cache again when background sync rejects after 504 (KI)", async () => {
      jest.useFakeTimers();
      let rejectSync: (error: Error) => void = () => {};
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSync = reject;
          })
      );

      const req = makeReq();
      const res = makeRes();
      const pending = revenueController.syncSubscriptions(req, res);
      jest.advanceTimersByTime(31_000);
      await jest.runAllTimersAsync();
      await pending;
      expect(res.status).toHaveBeenCalledWith(504);
      expect(cacheManager.deleteRevenueCache).toHaveBeenCalledTimes(1);

      rejectSync(new Error("background failed"));
      await Promise.resolve();
      await Promise.resolve();
      jest.useRealTimers();

      expect(cacheManager.deleteRevenueCache).toHaveBeenCalledTimes(1);
    });

    // Twitch 授權失效回 403 + TWITCH_REAUTH_REQUIRED。
    it("returns 403 TWITCH_REAUTH_REQUIRED when token is invalid", async () => {
      const { TwitchReauthRequiredError } = await import("../../../utils/errors");
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(
        new TwitchReauthRequiredError("Streamer not found or no valid token", false)
      );

      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: "Token expired - please re-login",
          code: "TWITCH_REAUTH_REQUIRED",
        })
      );
    });

    it("returns 500 (not 403) when a 5xx message contains an ID with 403", async () => {
      // includes("403") 誤判含 403 的 Twitch ID 已移除
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(
        new Error("Twitch API error 500 URL: subscriptions?broadcaster_id=14032")
      );
      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it("returns 403 when permission is denied", async () => {
      const { TwitchPermissionDeniedError } = await import("../../../utils/errors");
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(
        new TwitchPermissionDeniedError()
      );

      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: "Permission denied", code: "TWITCH_PERMISSION_DENIED" })
      );
    });

    it("returns 507 for subscription limit errors", async () => {
      const { SubscriptionLimitExceededError } = await import("../../../utils/errors");
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(
        new SubscriptionLimitExceededError("SUBSCRIPTION_LIMIT_EXCEEDED: hard limit")
      );

      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);

      expect(res.status).toHaveBeenCalledWith(507);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: "Subscription limit exceeded",
          code: "SUBSCRIPTION_LIMIT_EXCEEDED",
          details: "hard limit",
        })
      );
    });

    it("returns generic 500 with details in development on unexpected error", async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "development";
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(new Error("boom"));

      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: "Failed to sync subscriptions",
          code: "INTERNAL_ERROR",
          details: "boom",
        })
      );
      expect((res.json as jest.Mock).mock.calls[0][0]).not.toHaveProperty("stack");
      process.env.NODE_ENV = prevNodeEnv;
    });

    it("returns generic 500 without details outside development", async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "test";
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(new Error("boom"));

      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      // 走 sendError，形狀恰為 Error（無 details/stack 鍵）
      expect(res.json).toHaveBeenCalledWith({
        error: "Failed to sync subscriptions",
        code: "INTERNAL_ERROR",
      });
      process.env.NODE_ENV = prevNodeEnv;
    });

    it("handles undefined timer id in finally branch", async () => {
      const setTimeoutSpy = jest
        .spyOn(global, "setTimeout")
        .mockReturnValue(undefined as unknown as NodeJS.Timeout);
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockResolvedValue(undefined);

      const req = makeReq();
      const res = makeRes();
      await revenueController.syncSubscriptions(req, res);

      expect(res.json).toHaveBeenCalledWith({ success: true, message: "Subscription data synced" });
      setTimeoutSpy.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  describe("exportReport", () => {
    it("returns 400 for unsupported format", async () => {
      const req = makeReq({ query: { format: "xlsx" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: "Only CSV and PDF formats are supported",
          code: "BAD_REQUEST",
        })
      );
    });

    it("returns 400 when pdf days exceed max", async () => {
      const req = makeReq({ query: { format: "pdf", days: "100" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining("PDF export is limited"),
          code: "BAD_REQUEST",
        })
      );
    });

    it("streams csv export when format=csv", async () => {
      const csvSpy = spyOnPrivate<RevenueController["streamCsvExport"]>(
        revenueController,
        "streamCsvExport"
      ).mockResolvedValue(undefined);
      const req = makeReq({ query: { format: "csv", days: "14" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(csvSpy).toHaveBeenCalledWith(res, "streamer1", 14);
    });

    it("uses default csv format when format is omitted", async () => {
      const csvSpy = spyOnPrivate<RevenueController["streamCsvExport"]>(
        revenueController,
        "streamCsvExport"
      ).mockResolvedValue(undefined);
      const req = makeReq({ query: { days: "20" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(csvSpy).toHaveBeenCalledWith(res, "streamer1", 20);
    });

    it("streams pdf export when format=pdf", async () => {
      (revenueService.getSubscriptionStats as jest.Mock).mockResolvedValue([]);
      (revenueService.getBitsStats as jest.Mock).mockResolvedValue([]);
      (revenueService.getRevenueOverview as jest.Mock).mockResolvedValue(zeroOverview);
      const pdfSpy = spyOnPrivate<RevenueController["streamPdfExport"]>(
        revenueController,
        "streamPdfExport"
      ).mockImplementation(() => undefined);
      const req = makeReq({ query: { format: "pdf", days: "30" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(pdfSpy).toHaveBeenCalled();
    });

    // 渲染中途拋錯先 unpipe+destroy doc，JSON 500 不帶 PDF header
    it("unpipe and destroys pdf doc when rendering throws mid-stream", async () => {
      (revenueService.getSubscriptionStats as jest.Mock).mockResolvedValue([]);
      (revenueService.getBitsStats as jest.Mock).mockResolvedValue([]);
      (revenueService.getRevenueOverview as jest.Mock).mockResolvedValue(zeroOverview);
      const doc = {
        pipe: jest.fn(),
        unpipe: jest.fn(),
        destroy: jest.fn(),
        end: jest.fn(),
        fontSize: jest.fn(() => {
          throw new Error("render boom");
        }),
        font: jest.fn().mockReturnThis(),
        text: jest.fn().mockReturnThis(),
        moveDown: jest.fn().mockReturnThis(),
        moveTo: jest.fn().mockReturnThis(),
        lineTo: jest.fn().mockReturnThis(),
        stroke: jest.fn().mockReturnThis(),
        y: 100,
      };
      (PDFDocument as unknown as jest.Mock).mockImplementationOnce(() => doc);
      const req = makeReq({ query: { format: "pdf", days: "30" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(doc.unpipe).toHaveBeenCalledWith(res);
      expect(doc.destroy).toHaveBeenCalledTimes(1);
      expect(doc.end).not.toHaveBeenCalled();
      expect(res.removeHeader).toHaveBeenCalledWith("Content-Type");
      expect(res.status).toHaveBeenCalledWith(500);
    });

    // service 逾時往上丟 QUERY_TIMEOUT，PDF 匯出回 504 而非 500 / 空報表
    it("returns 504 QUERY_TIMEOUT when pdf data query times out", async () => {
      (revenueService.getSubscriptionStats as jest.Mock).mockResolvedValue([]);
      (revenueService.getBitsStats as jest.Mock).mockRejectedValue(
        new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT")
      );
      (revenueService.getRevenueOverview as jest.Mock).mockResolvedValue({});
      const pdfSpy = spyOnPrivate<RevenueController["streamPdfExport"]>(
        revenueController,
        "streamPdfExport"
      );
      const req = makeReq({ query: { format: "pdf", days: "30" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(res.status).toHaveBeenCalledWith(504);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "QUERY_TIMEOUT" }));
      expect(pdfSpy).not.toHaveBeenCalled();
    });

    // PDF 資料取得外層 25 秒上限（service 兩段串聯最久約 40 秒，
    // 可能先被反向代理切斷）。24,999ms 不回應、25,000ms 回 504；
    // 晚到 resolve/reject 不得二次回應或產 PDF。拿掉外層或改長
    // QUERY_TIMEOUT_MS 本測試即紅（不等 jest 逾時）。
    it.each(["resolve", "reject"] as const)(
      "returns 504 at exactly 25s when pdf data query hangs (late %s ignored)",
      async (late) => {
        jest.useFakeTimers();
        try {
          let settleBits!: (v: never) => void;
          const bitsDeferred = new Promise<never>((resolve, reject) => {
            settleBits = late === "resolve" ? resolve : reject;
          });
          (revenueService.getSubscriptionStats as jest.Mock).mockResolvedValue([]);
          (revenueService.getBitsStats as jest.Mock).mockReturnValue(bitsDeferred);
          (revenueService.getRevenueOverview as jest.Mock).mockResolvedValue({});
          const pdfSpy = spyOnPrivate<RevenueController["streamPdfExport"]>(
            revenueController,
            "streamPdfExport"
          );
          const req = makeReq({ query: { format: "pdf", days: "30" } });
          const res = makeRes();

          const p = revenueController.exportReport(req, res);
          await jest.advanceTimersByTimeAsync(24_999);
          expect(res.status).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(1);
          expect(res.status).toHaveBeenCalledWith(504);
          expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "QUERY_TIMEOUT" }));
          await p;
          expect(jest.getTimerCount()).toBe(0);

          settleBits((late === "resolve" ? [] : new Error("late failure")) as never);
          await Promise.resolve();
          await Promise.resolve();
          expect(res.json).toHaveBeenCalledTimes(1);
          expect(pdfSpy).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
          (revenueService.getSubscriptionStats as jest.Mock).mockReset();
          (revenueService.getBitsStats as jest.Mock).mockReset();
          (revenueService.getRevenueOverview as jest.Mock).mockReset();
        }
      }
    );

    it("returns 500 with suggestion when pdf generation fails", async () => {
      (revenueService.getSubscriptionStats as jest.Mock).mockRejectedValue(new Error("pdf failed"));
      const req = makeReq({ query: { format: "pdf", days: "30" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(logger.error).toHaveBeenCalledWith(
        "RevenueController",
        "PDF generation failed:",
        expect.any(Error)
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: "PDF generation failed", code: "INTERNAL_ERROR" })
      );
      // 回 JSON 前清掉可能已設定的 PDF header
      expect(res.removeHeader).toHaveBeenCalledWith("Content-Type");
      expect(res.removeHeader).toHaveBeenCalledWith("Content-Disposition");
    });

    it("includes pdf error details in development", async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "development";
      (revenueService.getSubscriptionStats as jest.Mock).mockRejectedValue(
        new Error("pdf dev failed")
      );

      const req = makeReq({ query: { format: "pdf", days: "30" } });
      const res = makeRes();
      await revenueController.exportReport(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: "PDF generation failed",
          code: "INTERNAL_ERROR",
          details: "pdf dev failed",
        })
      );
      process.env.NODE_ENV = prevNodeEnv;
    });

    it("returns outer 500 when streamer id is missing", async () => {
      const req = makeReq({ user: undefined });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Failed to export report",
        code: "INTERNAL_ERROR",
      });
    });
  });

  // -------------------------------------------------------------------------
  describe("streamCsvExport", () => {
    it("writes csv header and merged rows from subscriptions and bits", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          date: "2025-01-01",
          totalBits: BigInt(250),
          eventCount: BigInt(2),
        },
        {
          date: "2025-01-03",
          totalBits: BigInt(100),
          eventCount: BigInt(1),
        },
      ]);
      assignPrivate(prisma, "subscriptionSnapshot", {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              snapshotDate: new Date("2025-01-01T00:00:00.000Z"),
              tier1Count: 3,
              tier2Count: 1,
              tier3Count: 0,
              totalSubscribers: 4,
              estimatedRevenue: 20,
            },
          ])
          .mockResolvedValueOnce([]),
      });

      const res = makeRes();
      await revenueController["streamCsvExport"](res, "streamer1", 30);

      expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "text/csv; charset=utf-8");
      // 完整產物逐字比對（BOM+表頭+列，write 次數不拘）
      const csv = (res.write as jest.Mock).mock.calls.map((c) => c[0]).join("");
      expect(csv).toBe(
        "\ufeffDate,Tier1,Tier2,Tier3,Total,SubMonthlyRate,Bits,BitsRevenue,SubDailyEstimate\n" +
          "2025-01-01,3,1,0,4,20.00,250,2.50,0.6667\n" +
          "2025-01-03,,,,,,100,1.00,\n"
      );
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    // 同日多列 bits 應累加而非覆寫
    it("accumulates bits rows sharing the same date (HT/HN)", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { date: "2025-01-01", totalBits: BigInt(250), eventCount: BigInt(2) },
        {
          date: "2025-01-01",
          totalBits: BigInt(50),
          eventCount: BigInt(1),
        },
      ]);
      assignPrivate(prisma, "subscriptionSnapshot", {
        findMany: jest.fn().mockResolvedValue([]),
      });

      const res = makeRes();
      await revenueController["streamCsvExport"](res, "streamer1", 30);

      expect(res.write).toHaveBeenCalledWith(expect.stringContaining("2025-01-01,,,,,,300,3.00,"));
    });

    it("handles to_char string bits rows and subscription rows without bits", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        {
          date: "2025-01-02",
          totalBits: BigInt(0),
          eventCount: BigInt(0),
        },
      ]);
      assignPrivate(prisma, "subscriptionSnapshot", {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              snapshotDate: new Date("2025-01-04T00:00:00.000Z"),
              tier1Count: 1,
              tier2Count: 0,
              tier3Count: 0,
              totalSubscribers: 1,
              estimatedRevenue: 0,
            },
          ])
          .mockResolvedValueOnce([]),
      });

      const res = makeRes();
      await revenueController["streamCsvExport"](res, "streamer1", 7);

      expect(res.write).toHaveBeenCalledWith(
        expect.stringContaining("2025-01-04,1,0,0,1,0.00,0,0.00")
      );
      expect(res.write).toHaveBeenCalledWith(expect.stringContaining("2025-01-02,,,,,,0,0.00,"));
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it("does not write anything when the bits query fails", async () => {
      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("db down"));
      const res = makeRes();

      await expect(revenueController["streamCsvExport"](res, "streamer1", 30)).rejects.toThrow(
        "db down"
      );
      expect(res.write).not.toHaveBeenCalled();
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
    });

    it("does not write anything when a later subscription batch fails", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      const fullBatch = Array.from({ length: 50 }, (_, i) => ({
        snapshotDate: new Date(Date.UTC(2025, 0, 1 + i)),
        tier1Count: 1,
        tier2Count: 0,
        tier3Count: 0,
        totalSubscribers: 1,
        estimatedRevenue: 0,
      }));
      assignPrivate(prisma, "subscriptionSnapshot", {
        findMany: jest
          .fn()
          .mockResolvedValueOnce(fullBatch)
          .mockRejectedValueOnce(new Error("batch failed")),
      });
      const res = makeRes();

      await expect(revenueController["streamCsvExport"](res, "streamer1", 30)).rejects.toThrow(
        "batch failed"
      );
      expect(res.write).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
    });

    it("exportReport returns 500 instead of a truncated CSV when the query fails", async () => {
      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("db down"));
      const req = makeReq({ query: { format: "csv", days: "30" } });
      const res = makeRes();

      await revenueController.exportReport(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Failed to export report",
        code: "INTERNAL_ERROR",
      });
      expect(res.write).not.toHaveBeenCalled();
    });

    // CSV 資料段外層 25 秒上限，逾時回 504 而非 500，且必在
    // 寫 header 前（不寫任何 byte）。三案：bits 查詢卡住晚到
    // resolve/reject、bits 已回但訂閱批次卡住（只包 bits 的錯誤
    // 實作會紅）。findMany 必須明確 mock，否則晚到 resolve 會在
    // findMany 丟 TypeError、實際只測到 reject（假綠）。
    it.each(["bits-resolve", "bits-reject", "subs-hang"] as const)(
      "exportReport returns 504 at exactly 25s when csv data query hangs (%s)",
      async (scenario) => {
        jest.useFakeTimers();
        let settle!: (v: never) => void;
        const deferred = new Promise<never>((resolve, reject) => {
          settle = scenario === "bits-reject" ? reject : resolve;
        });
        const findMany = jest.fn().mockResolvedValue([]);
        assignPrivate(prisma, "subscriptionSnapshot", { findMany });
        if (scenario === "subs-hang") {
          (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
          findMany.mockReturnValue(deferred);
        } else {
          (prisma.$queryRaw as jest.Mock).mockReturnValue(deferred);
        }
        try {
          const req = makeReq({ query: { format: "csv", days: "30" } });
          const res = makeRes();

          const p = revenueController.exportReport(req, res);
          await jest.advanceTimersByTimeAsync(24_999);
          expect(res.status).not.toHaveBeenCalled();
          expect(res.write).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(1);
          expect(res.status).toHaveBeenCalledWith(504);
          expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "QUERY_TIMEOUT" }));
          await p;
          expect(jest.getTimerCount()).toBe(0);

          settle((scenario === "bits-reject" ? new Error("late failure") : []) as never);
          await jest.advanceTimersByTimeAsync(0);
          expect(res.json).toHaveBeenCalledTimes(1);
          expect(res.setHeader).not.toHaveBeenCalled();
          expect(res.write).not.toHaveBeenCalled();
          expect(res.end).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
          (prisma.$queryRaw as jest.Mock).mockReset();
          findMany.mockReset();
        }
      }
    );

    // 同 streamer 同天數併發匯出共用同一 in-flight 查詢
    // （逾時重試不疊加）；不同天數不共用；完成後下一次重新查。
    it("dedupes concurrent csv exports for same streamer and range (ZM)", async () => {
      const resolvers: Array<(v: never[]) => void> = [];
      (prisma.$queryRaw as jest.Mock).mockImplementation(
        () => new Promise<never[]>((resolve) => resolvers.push(resolve))
      );
      assignPrivate(prisma, "subscriptionSnapshot", { findMany: jest.fn().mockResolvedValue([]) });
      try {
        const res1 = makeRes();
        const res2 = makeRes();
        const p1 = revenueController.exportReport(
          makeReq({ query: { format: "csv", days: "30" } }),
          res1
        );
        const p2 = revenueController.exportReport(
          makeReq({ query: { format: "csv", days: "30" } }),
          res2
        );
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
        resolvers[0]!([]);
        await Promise.all([p1, p2]);
        expect(res1.end).toHaveBeenCalledTimes(1);
        expect(res2.end).toHaveBeenCalledTimes(1);

        const p3 = revenueController.exportReport(
          makeReq({ query: { format: "csv", days: "30" } }),
          makeRes()
        );
        const p4 = revenueController.exportReport(
          makeReq({ query: { format: "csv", days: "14" } }),
          makeRes()
        );
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
        resolvers[1]!([]);
        resolvers[2]!([]);
        await Promise.all([p3, p4]);
      } finally {
        (prisma.$queryRaw as jest.Mock).mockReset();
      }
    });
  });

  // -------------------------------------------------------------------------
  describe("streamPdfExport", () => {
    it("sets pdf headers and ends document", () => {
      const res = makeRes();

      revenueController["streamPdfExport"](
        res,
        {
          subscriptions: {
            hasSnapshot: true,
            current: 1,
            estimatedMonthlyRevenue: 4.99,
            tier1: 1,
            tier2: 0,
            tier3: 0,
          },
          bits: { totalBits: 100, estimatedRevenue: 1, eventCount: 1 },
          totalEstimatedRevenue: 5.99,
          monthToDate: {
            startDate: "2025-01-01",
            endDate: "2025-01-30",
            days: 30,
            snapshotDays: 1,
            subscriptionRevenue: 4.99,
            totalRevenue: 5.99,
          },
        },
        [
          {
            date: "2025-01-01",
            tier1Count: 1,
            tier2Count: 0,
            tier3Count: 0,
            totalSubscribers: 1,
            estimatedRevenue: 4.99,
          },
        ],
        [{ date: "2025-01-01", totalBits: 100, estimatedRevenue: 1, eventCount: 1 }],
        30
      );

      expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "application/pdf");
      expect(PDFDocument).toHaveBeenCalledTimes(1);
    });

    it("handles empty subscription and bits arrays", () => {
      const res = makeRes();

      revenueController["streamPdfExport"](res, zeroOverview, [], [], 7);

      expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "application/pdf");
    });
  });
});
