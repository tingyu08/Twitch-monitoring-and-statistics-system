import http from "http";
import app from "./app";
import { unifiedTwitchService } from "./services/unified-twitch.service";
import { chatListenerManager } from "./services/chat-listener-manager";
import { webSocketGateway } from "./services/websocket.gateway";
import { startAllJobs, stopAllJobs } from "./jobs";
import { startWorkers } from "./workers";
import {
  createGracefulShutdownTrigger,
  registerShutdownProcessHandlers,
  runGracefulShutdown,
} from "./shutdown";
import { twurpleEventSubService } from "./services/twurple-eventsub.service";
import { logger } from "./utils/logger";
import { memoryMonitor } from "./utils/memory-monitor";
import { markStartupFailure, markStartupSuccess } from "./utils/startup-state";
import { viewerMessageRepository } from "./services/viewer-message.repository";
import { revenueSyncQueue } from "./utils/revenue-sync-queue";
import { dataExportQueue } from "./utils/data-export-queue";
import {
  drainHeartbeatsForShutdown,
  stopAcceptingHeartbeats,
} from "./modules/extension/heartbeat-ingest.service";
import { TokenStatus } from "./types/db-values";
import { readEnv } from "./config/env-schema";

const PORT = readEnv("PORT"); // XX：不再直讀，env-schema 統一驗證
const JOB_START_RETRY_DELAY_MS = 5 * 60 * 1000;
const JOB_START_MAX_RETRIES = 12;

const httpServer = http.createServer(app);

// 初始化 WebSocket
webSocketGateway.initialize(httpServer);

// 佇列 worker 集中啟動（import API 模組本身不啟動 worker）
startWorkers();

// ========== 優雅關閉處理 ==========
const startupTimeoutHandles = new Set<NodeJS.Timeout>();
const startupImmediateHandles = new Set<NodeJS.Immediate>();

function scheduleStartupTimeout(
  callback: () => void | Promise<void>,
  delayMs: number
): NodeJS.Timeout {
  const handle = setTimeout(() => {
    startupTimeoutHandles.delete(handle);
    void callback();
  }, delayMs);
  startupTimeoutHandles.add(handle);
  return handle;
}

function scheduleStartupImmediate(callback: () => void | Promise<void>): NodeJS.Immediate {
  const handle = setImmediate(() => {
    startupImmediateHandles.delete(handle);
    void callback();
  });
  startupImmediateHandles.add(handle);
  return handle;
}

function clearPendingStartupTasks(): void {
  for (const timeoutHandle of startupTimeoutHandles) {
    clearTimeout(timeoutHandle);
  }
  startupTimeoutHandles.clear();

  for (const immediateHandle of startupImmediateHandles) {
    clearImmediate(immediateHandle);
  }
  startupImmediateHandles.clear();
}

let jobsStarted = false;

function startJobsWithMemoryGuard(attempt: number = 1): void {
  if (jobsStarted || shutdownTrigger.isShuttingDown()) {
    return;
  }

  if (!memoryMonitor.isOverLimit() || attempt >= JOB_START_MAX_RETRIES) {
    if (memoryMonitor.isOverLimit()) {
      logger.warn(
        "Server",
        `記憶體長時間偏高，已達重試上限 (${attempt}/${JOB_START_MAX_RETRIES})，強制啟動定時任務`
      );
    }

    startAllJobs();
    jobsStarted = true;
    logger.info("Server", "定時任務已啟動（含記憶體保護重試）");
    return;
  }

  logger.warn(
    "Server",
    `啟動定時任務前記憶體偏高，第 ${attempt}/${JOB_START_MAX_RETRIES} 次延遲 ${Math.floor(
      JOB_START_RETRY_DELAY_MS / 1000
    )} 秒後重試`
  );

  scheduleStartupTimeout(() => {
    startJobsWithMemoryGuard(attempt + 1);
  }, JOB_START_RETRY_DELAY_MS);
}

// 觸發/強制退出/exit code 邏輯抽到 shutdown.ts（可測）。
// gracefulShutdown 帶 exitCode：SIGTERM/SIGINT 為 0、uncaughtException 為 1，
// 以前崩潰後也 exit(0)，Docker restart policy 與監控都看不到異常。
const shutdownTrigger = createGracefulShutdownTrigger({
  onStart: clearPendingStartupTasks,
  // 給予 10 秒完成關閉（流程本身也以 10 秒為期限，見 shutdown.ts）
  forceExitMs: 10000,
  exit: (code) => process.exit(code),
  // 線性關閉流程抽到 shutdown.ts（可單元測試）。
  // 順序：停定時任務 → 斷聊天 → 關 HTTP → 斷 WebSocket → 排乾訊息 →
  // 關 queues → 斷殘留連線 → 斷 DB。
  run: () =>
    runGracefulShutdown(
      {
        stopAcceptingHeartbeats: () => stopAcceptingHeartbeats(),
        stopAllJobs: () => stopAllJobs(),
        shutdownChat: () => chatListenerManager.shutdown(),
        httpServer,
        shutdownGateway: () => webSocketGateway.shutdown(),
        drainMessages: (deadlineMs) => viewerMessageRepository.drainForShutdown(deadlineMs),
        drainHeartbeats: (deadlineMs) => drainHeartbeatsForShutdown(deadlineMs),
        shutdownQueues: () =>
          Promise.all([revenueSyncQueue.shutdown(), dataExportQueue.shutdown()]).then(
            (): void => undefined
          ),
        disconnectPrisma: async () => {
          const { prisma } = await import("./db/prisma");
          await prisma.$disconnect();
        },
      },
      { deadlineMs: 10000 }
    ),
});

// 註冊信號處理器與未捕獲錯誤處理（SIGTERM/SIGINT → 0、uncaughtException → 1）
registerShutdownProcessHandlers(process, shutdownTrigger.trigger);

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`伺服器運行於 http://0.0.0.0:${PORT}`);
  console.log(`🚀 環境: ${process.env.NODE_ENV || "development"}`);

  // 啟動記憶體監控（生產環境自動啟動，開發環境手動啟動）
  if (process.env.NODE_ENV !== "production") {
    memoryMonitor.start(60000); // 開發環境每分鐘檢查一次
  }

  // 延遲初始化：使用 setImmediate 避免啟動時記憶體峰值
  // 先讓 Express 伺服器完全啟動，再逐步載入背景服務
  scheduleStartupImmediate(async () => {
    try {
      // 0. 預熱 Prisma 連線（在背景執行，不阻塞啟動）
      // 減少重試次數和超時時間，避免阻塞太久
      const { warmupConnection } = await import("./db/prisma");
      const connectionReady = await warmupConnection(2, 8000);
      if (!connectionReady) {
        // 以前這裡寫「將在首次請求時重試」，但沒有任何
        // 首次請求重試的路徑。實際的恢復路徑是 keep-alive（背景定時 ping）
        // 與 update-live-status 每輪自行重試預熱。
        logger.warn(
          "Server",
          "Prisma 連線預熱失敗，keep-alive 與 update-live-status 會在背景重試預熱"
        );
      }

      // 0.05 嘗試連線 Redis（連不上則自動 fallback 到 In-Memory 模式）
      // YZ 記錄：initRedis 大致有界（ioredis 預設 connectTimeout
      // 10 秒、已設 commandTimeout 2 秒，首次連線錯誤即 reject、
      // 背景續連），例外是 Redis 卡在 LOADING：ready check 重試
      // 間隔有 cap、總時限沒有，connect() 不返回時下方 jobs／
      // Twitch／EventSub 排程全不啟動，公開 health 的 degraded
      // 仍是 false（/detailed 的 twitchChat／listenerManager 會
      // 顯示 unhealthy，EventSub 卡住則兩邊都看不到）。不在此
      // race proceed-before-ready：那會改快取世代語意，另批評估。
      // 啟動看門狗（慢就先 markStartupFailure）同樣延後另批：
      // 本批後非分散式模式已知主要卡點都有出口（warmup／時區
      // 檢查、EventSub 監控查詢、chat token 查詢皆有逾時；
      // markAsReady 靠 undici 約 300 秒／請求切斷、最後 throw
      // 標 failure），殘餘為分散式協調器 DB 查詢、unified
      // initialize 其餘 await、autoJoin job 的 findMany（YY 掃描
      // 其他 job 中，不在本批動）、markTokenInvalid 寫入。
      const { initRedis } = await import("./utils/redis-client");
      await initRedis();

      // 第 6 輪審查 VZ：warmup/initRedis 進行中關機時，onStart 清 pending
      // 排程的當下後續 timer 還沒建立，不在這裡檢查就會在關機流程中又
      // 排下快取預熱、jobs、Twitch、EventSub 的啟動。
      if (shutdownTrigger.isShuttingDown()) {
        return;
      }

      // WN（ARC-11，方案 C-3）：排程補撈 DB 裡崩潰/部署遺留的
      // watch-time 重算待辦（只排 timer，flush 時才查 DB）。
      viewerMessageRepository.resumePersistedWatchTimeTargets();

      // 0.1 啟動後預熱活躍觀眾快取，降低首批請求延遲
      scheduleStartupTimeout(
        async () => {
          try {
            const { warmViewerChannelsCache } = await import("./modules/viewer/viewer.service");
            await warmViewerChannelsCache(100);
            logger.info("Server", "活躍觀眾 channels 快取預熱完成");
          } catch (error) {
            logger.warn("Server", "活躍觀眾快取預熱失敗", error);
          }
        },
        process.env.NODE_ENV === "production" ? 15000 : 3000
      );

      // 0.2 預熱 Revenue 快取（有 Streamer token 時），降低首請求延遲
      scheduleStartupTimeout(
        async () => {
          try {
            const { revenueService } = await import("./modules/streamer/revenue.service");
            const streamers = await (
              await import("./db/prisma")
            ).prisma.streamer.findMany({
              where: { twitchTokens: { some: { status: TokenStatus.ACTIVE } } },
              select: { id: true },
              take: 5,
            });
            await Promise.allSettled(
              streamers.map((streamer: { id: string }) =>
                revenueService.prewarmRevenueCache(streamer.id)
              )
            );
            if (streamers.length > 0) {
              logger.info("Server", `Revenue 快取預熱完成 (${streamers.length} streamers)`);
            }
          } catch (error) {
            logger.warn("Server", "Revenue 快取預熱失敗", error);
          }
        },
        process.env.NODE_ENV === "production" ? 20000 : 5000
      );

      // 1. 先啟動定時任務（輕量級）- 但在生產環境延遲啟動
      if (process.env.NODE_ENV === "production") {
        // 生產環境：延遲 60 秒後嘗試啟動，若記憶體偏高則持續重試
        scheduleStartupTimeout(() => {
          startJobsWithMemoryGuard();
        }, 60000); // 從 30 秒增加到 60 秒
      } else {
        startJobsWithMemoryGuard();
      }

      // 2. （原「初始化 Token 管理系統」步驟已移除——它註冊的
      //    刷新失敗回調是死碼，卻會把 tokenManagement 標成啟動成功。刷新失敗改由
      //    chat / Helix 各自的 provider 處理。）

      // 3. 延遲初始化 Twitch 服務
      // 生產環境：延遲 5 秒（讓健康檢查快速通過）
      // 開發環境：延遲 3 秒
      const twitchInitDelay = process.env.NODE_ENV === "production" ? 5000 : 3000;
      scheduleStartupTimeout(async () => {
        try {
          logger.info("Server", "正在初始化 Twitch 服務...");
          // 先啟動協調器（分散式鎖心跳），自動 join 自己頻道才取得到鎖
          await chatListenerManager.start();
          await unifiedTwitchService.initialize();
          logger.info("Server", "Twitch 服務初始化完成");
          markStartupSuccess("twitch");
        } catch (error) {
          logger.error("Server", "Twitch 服務初始化失敗", error);
          markStartupFailure("twitch");
        }
      }, twitchInitDelay);

      // 4. 延遲初始化 EventSub（如果啟用）
      const eventsubEnabled = readEnv("EVENTSUB_ENABLED");
      const eventsubSecret = process.env.EVENTSUB_SECRET;
      const eventsubCallbackUrl = readEnv("EVENTSUB_CALLBACK_URL");

      if (eventsubEnabled && eventsubSecret && eventsubCallbackUrl) {
        // 生產環境：進一步延遲（15 秒），開發環境：10 秒
        const eventsubDelay = process.env.NODE_ENV === "production" ? 15000 : 10000;
        const initEventSub = async (): Promise<void> => {
          // 關機中不重試初始化
          if (shutdownTrigger.isShuttingDown()) return;
          try {
            await twurpleEventSubService.initialize(app, {
              secret: eventsubSecret,
              hostName: eventsubCallbackUrl,
              pathPrefix: "/api/eventsub",
            });
            logger.info("Server", "Twurple EventSub 初始化成功");
            markStartupSuccess("eventsub");
          } catch (error) {
            logger.error("Server", "EventSub 初始化失敗，5 分鐘後背景重試", error);
            markStartupFailure("eventsub");
            // 暫時性失敗不可讓 EventSub 整個 process 生命週期失效
            scheduleStartupTimeout(() => void initEventSub(), 5 * 60 * 1000);
          }
        };
        scheduleStartupTimeout(() => void initEventSub(), eventsubDelay);
      } else {
        logger.info("Server", "EventSub 未啟用 (請設定 EVENTSUB_ENABLED=true 以啟用)");
      }
    } catch (error) {
      logger.error("Server", "背景服務初始化失敗", error);
      markStartupFailure("backgroundInit");
    }
  });
});
