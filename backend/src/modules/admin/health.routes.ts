/**
 * Health Check Routes
 *
 * 提供系統健康狀態檢查端點
 */

import { Router, Request, Response } from "express";
import { chatListenerManager } from "../../services/chat-listener-manager";
import { distributedCoordinator } from "../../services/distributed-coordinator";
import { twurpleChatService } from "../../services/twitch-chat.service";
// ZY 殘餘：health 尚有 3 處直查（runDbCheck 與 /detailed 的 SELECT 1、
// getPendingMigrations(prisma)），待 ZW 逾時改版合併後抽 health.service
// 再移除本 disable（屆時 unused disable 會讓 lint 轉紅提醒）。
// eslint-disable-next-line no-restricted-imports
import { prisma } from "../../db/prisma";
import { cacheManager } from "../../utils/cache-manager";
import { logger } from "../../utils/logger";
import { getFailedStartupComponents, isStartupDegraded } from "../../utils/startup-state";
import { requireAdmin, requireAuth } from "../auth/auth.middleware";
import { noCache } from "../../middlewares/cache-control.middleware";
import { getPendingMigrations } from "../../utils/migration-guard";
import { getJobStatusSnapshot } from "../../utils/job-status";
import { getJobCircuitBreakerSnapshot } from "../../utils/job-circuit-breaker";
import { readEnv } from "../../config/env-schema";
import { resolveHeapThresholdsMB } from "../../utils/memory-monitor";
import { sendError } from "../../utils/error-response";

const healthRoutes = Router();

// 快取最後一次成功的資料庫檢查時間
let lastDbCheckTime = 0;
let lastDbCheckSuccess = false;
const DB_CHECK_CACHE_MS = 30 * 1000; // 30 秒快取
// 失敗也短暫快取 + single-flight，DB 故障時公開
// /api/health 不會每請求新開查詢塞爆連線池佇列
const DB_CHECK_FAILURE_CACHE_MS = 5 * 1000;
let dbCheckInFlight: Promise<void> | null = null;

/** 測試用：重置 DB 檢查快取狀態 */
export function resetHealthCacheForTests(): void {
  lastDbCheckTime = 0;
  lastDbCheckSuccess = false;
  dbCheckInFlight = null;
}

function runDbCheck(): Promise<void> {
  if (!dbCheckInFlight) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("DB check timeout")), 5000);
    });
    dbCheckInFlight = Promise.race([
      (async () => {
        await prisma.$queryRaw`SELECT 1`;
        // production 有未套用 migration 時視為不健康（503），
        // 部署回滾而非假成功；套用後下一次檢查自動恢復
        const pending = await getPendingMigrations(prisma);
        if (pending.length > 0) {
          throw new Error(`Pending migrations: ${pending.length}`);
        }
      })(),
      timeoutPromise,
    ])
      .then(
        (): void => undefined,
        (error: unknown) => {
          throw error;
        }
      )
      .finally(() => {
        // 檢查先完成時清掉逾時計時器，不讓它多掛 5 秒
        if (timeoutId) clearTimeout(timeoutId);
        dbCheckInFlight = null;
      });
  }
  return dbCheckInFlight;
}

/**
 * degraded 每次即時計算。除了啟動失敗的元件，production 下
 * 聊天監聽停用（未設 bot）、連線失敗或斷線也算 degraded。開發環境常不設 bot，
 * 不納入聊天狀態以免誤報。
 */
function computeDegraded(): boolean {
  if (isStartupDegraded()) return true;
  return process.env.NODE_ENV === "production" && twurpleChatService.isUnavailable();
}

/**
 * 超輕量級 Ping 端點（給 UptimeRobot 使用）
 * GET /api/health/ping
 *
 * 這個端點不做任何資料庫查詢，只回傳基本狀態
 * 用於外部 uptime 監控探活
 */
healthRoutes.get("/ping", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
  });
});

/**
 * 基本健康檢查（含快取優化）
 * GET /api/health
 *
 * 加 degraded 欄位，反映背景服務（Token 管理、Twitch、
 * EventSub）初始化是否失敗。只回布林值，不列元件與錯誤（公開端點）。
 * degraded 時仍回 200：deploy.sh 只看 r.ok，背景服務多半依賴外部
 * Twitch API／token，外部故障不該讓部署回滾成舊版（舊版一樣連不上），
 * 也不該讓 orchestrator 反覆重啟一個仍能服務 API 的容器。只有資料庫
 * 不通（真的無法服務）才回 503。
 */
healthRoutes.get("/", async (_req: Request, res: Response) => {
  try {
    const now = Date.now();

    // 失敗結果快取 5 秒，期間直接回 503 不打 DB
    if (!lastDbCheckSuccess && now - lastDbCheckTime < DB_CHECK_FAILURE_CACHE_MS) {
      return res.status(503).json({
        status: "unhealthy",
        degraded: computeDegraded(),
        timestamp: new Date().toISOString(),
        error: "Database connection failed",
        code: "SERVICE_UNAVAILABLE",
        cached: true,
      });
    }

    // 如果快取還有效，使用快取結果
    if (now - lastDbCheckTime < DB_CHECK_CACHE_MS && lastDbCheckSuccess) {
      return res.json({
        status: "healthy",
        degraded: computeDegraded(),
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        cached: true,
      });
    }

    await runDbCheck();

    // 更新快取
    lastDbCheckTime = now;
    lastDbCheckSuccess = true;

    res.json({
      status: "healthy",
      degraded: computeDegraded(),
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      cached: false,
    });
  } catch (error) {
    lastDbCheckSuccess = false;
    lastDbCheckTime = Date.now();

    // 不回傳 error.message——PrismaPg 的錯誤訊息可能帶有
    // DB 主機和埠；真正的錯誤只寫 log。deploy.sh 只看 r.ok，不受影響。
    logger.error("Health", "基本健康檢查失敗", error);
    res.status(503).json({
      status: "unhealthy",
      degraded: computeDegraded(),
      timestamp: new Date().toISOString(),
      error: "Database connection failed",
      code: "SERVICE_UNAVAILABLE",
    });
  }
});

/**
 * 詳細健康檢查
 * GET /api/health/detailed
 *
 * 列出頻道、instance、channel lock 等內部資訊，必須登入且為
 * 管理員（與 /api/admin/performance 相同模式）。/ 與 /ping 維持公開、
 * 不限流（deploy.sh 每 5 秒 poll /api/health，429 會觸發假 rollback）。
 */
healthRoutes.get(
  "/detailed",
  requireAuth(["streamer"]),
  requireAdmin,
  noCache,
  async (_req: Request, res: Response) => {
    try {
      // 1. 資料庫檢查。ZW：重用 runDbCheck（5 秒逾時＋
      // single-flight）——舊版裸 SELECT 1 無逾時，DB 卡死時
      // detailed 永不返回；且與公開 /api/health 對未套用
      // migration 說法矛盾（公開回 503、detailed 顯示 healthy）。
      // runDbCheck 不讀寫成功/失敗快取（快取只在 / handler），
      // detailed 呼叫不污染公開探針的快取節奏。
      let dbStatus = "healthy";
      try {
        await runDbCheck();
      } catch (error) {
        // ZW：補 log 分辨逾時/池滿/拒絕連線/pending migration，
        // 舊版 catch 完全無聲
        logger.warn("Health", "詳細健康檢查資料庫檢查失敗", error);
        dbStatus = "unhealthy";
      }

      // 2. Twurple Chat 狀態
      const chatStatus = twurpleChatService.getStatus();

      // 3. Listener Manager 狀態
      const listenerHealth = chatListenerManager.getHealthStatus();
      const listenerStats = chatListenerManager.getStats();

      // 4. 系統資訊
      const memUsage = process.memoryUsage();

      // VU（ERR-2）：背景 job 最近一次結果。以前 job 失敗算成功，
      // Twitch 全掛時快照仍顯示正常；現在 failure 降 degraded。
      // partial 只反映在 components.jobs.status，不降整體——否則
      // 一個頻道逾時就讓 health 黃燈到下一輪（sync-videos 6 小時）。
      // unknown（重啟後尚未跑過）同理不降整體，但如實顯示。
      const jobRuns = getJobStatusSnapshot();
      const jobsStatus = jobRuns.some((job) => job.lastOutcome === "failure")
        ? "degraded"
        : jobRuns.some((job) => job.lastOutcome === "partial")
          ? "partial"
          : jobRuns.some((job) => job.lastOutcome === "unknown")
            ? "unknown"
            : "healthy";

      // 決定整體狀態
      let overallStatus: "healthy" | "degraded" | "unhealthy" = "healthy";
      if (dbStatus === "unhealthy" || listenerHealth.status === "unhealthy") {
        overallStatus = "unhealthy";
      } else if (listenerHealth.status === "degraded" || jobsStatus === "degraded") {
        overallStatus = "degraded";
      }

      // 5. 快取統計
      const cacheStats = cacheManager.getStats();

      // 記憶體警告檢查（WI/ARC-7：門檻與 admin performance health 統一
      // 走 resolveHeapThresholdsMB，不再寫死 400/300；僅供回應判讀，
      // 不影響整體 status，jobs 區塊不動）
      const heapUsedMB = memUsage.heapUsed / 1024 / 1024;
      const heapThresholds = resolveHeapThresholdsMB();
      const memoryWarning =
        heapUsedMB >= heapThresholds.criticalMB
          ? "high"
          : heapUsedMB >= heapThresholds.warningMB
            ? "medium"
            : "normal";

      res.json({
        status: overallStatus,
        timestamp: new Date().toISOString(),
        components: {
          database: {
            status: dbStatus,
          },
          twitchChat: {
            status: chatStatus.connected ? "healthy" : "unhealthy",
            connected: chatStatus.connected,
            channelCount: chatStatus.channelCount,
          },
          listenerManager: {
            status: listenerHealth.status,
            ...listenerStats,
          },
          cache: {
            status: "healthy",
            ...cacheStats,
          },
          // 僅管理員端點列出初始化失敗的元件名稱（不含錯誤細節）。
          startup: {
            status: isStartupDegraded() ? "degraded" : "healthy",
            failedComponents: getFailedStartupComponents(),
          },
          // VU（ERR-2）：job 最近一次結果與熔斷器狀態。
          // lastError 只含 name/code/statusCode，不含 message（可能
          // 帶 DB 主機或 client_secret，見 job-status.ts）。
          jobs: {
            status: jobsStatus,
            runs: jobRuns,
            circuitBreaker: getJobCircuitBreakerSnapshot(),
          },
        },
        system: {
          uptime: process.uptime(),
          memory: {
            heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024) + " MB",
            heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024) + " MB",
            rss: Math.round(memUsage.rss / 1024 / 1024) + " MB",
            warning: memoryWarning,
          },
          nodeVersion: process.version,
          platform: process.platform,
          env: process.env.NODE_ENV || "development",
        },
      });
    } catch (err) {
      // VU（ERR-3）：不回傳 err.message（Prisma/Twurple 訊息可能帶
      // 主機或 secret），與基本健康檢查同一原則；細節只寫 log。
      logger.error("Health", "詳細健康檢查失敗", err);
      res.status(500).json({
        status: "error",
        timestamp: new Date().toISOString(),
        error: "Internal Server Error",
        code: "INTERNAL_ERROR",
      });
    }
  }
);

/**
 * 監聽器狀態
 * GET /api/health/listeners
 *
 * 列出頻道名，僅限管理員。
 */
healthRoutes.get(
  "/listeners",
  requireAuth(["streamer"]),
  requireAdmin,
  noCache,
  (_req: Request, res: Response) => {
    const health = chatListenerManager.getHealthStatus();
    const stats = chatListenerManager.getStats();
    const channels = chatListenerManager.getChannels();

    res.json({
      ...health,
      stats,
      channels: channels.map((ch) => ({
        name: ch.channelName,
        isLive: ch.isLive,
        priority: ch.priority,
        lastActivity: ch.lastActivity,
      })),
    });
  }
);

/**
 * 分佈式協調器狀態
 * GET /api/health/distributed
 *
 * 列出 instance ID、channel lock 與 heartbeat，僅限管理員。
 */
healthRoutes.get(
  "/distributed",
  requireAuth(["streamer"]),
  requireAdmin,
  noCache,
  async (_req: Request, res: Response) => {
    try {
      // ZW：循序 await（非 Promise.all）——第一支逾時/失敗就
      // 不送第二支，DB 全卡死時只放棄一條池連線（ZN「逾時跳過
      // 其餘段避免占池」同一原則）；兩支各 5 秒逾時見 coordinator。
      const instances = await distributedCoordinator.getAllInstances();
      const locks = await distributedCoordinator.getChannelLocks();
      const currentInstanceId = distributedCoordinator.getInstanceId();
      const acquiredChannels = distributedCoordinator.getAcquiredChannels();

      res.json({
        enabled: readEnv("ENABLE_DISTRIBUTED_MODE"),
        currentInstance: {
          id: currentInstanceId,
          acquiredChannels: acquiredChannels.length,
          channels: acquiredChannels,
        },
        allInstances: instances,
        channelLocks: locks.map((lock) => ({
          channelId: lock.channelId,
          instanceId: lock.instanceId,
          acquiredAt: lock.acquiredAt,
          lastHeartbeat: lock.lastHeartbeat,
        })),
      });
    } catch (error) {
      // ZW：查詢失敗/逾時明確回 500，不再以空陣列假裝沒有
      // 實例/鎖；不回傳 error.message（可能帶 DB 主機，VU ERR-3
      // 同一原則），細節只寫 log。形狀為已文件化的 InternalError。
      logger.error("Health", "分散式狀態查詢失敗", error);
      sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
    }
  }
);

export { healthRoutes };
