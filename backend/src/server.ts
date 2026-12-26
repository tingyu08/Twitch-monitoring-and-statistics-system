import http from "http";
import app from "./app";
import { unifiedTwitchService } from "./services/unified-twitch.service";
import { chatListenerManager } from "./services/chat-listener-manager";
import { webSocketGateway } from "./services/websocket.gateway";
import { startAllJobs, startAutoJoinLiveChannelsJob, stopAllJobs } from "./jobs";
import { startWorkers } from "./workers";
import {
  createGracefulShutdownTrigger,
  registerShutdownProcessHandlers,
  runGracefulShutdown,
  SHUTDOWN_DEADLINE_MS,
  SHUTDOWN_FORCE_EXIT_MS,
} from "./shutdown";
import { twurpleEventSubService } from "./services/twurple-eventsub.service";
import { logger } from "./utils/logger";
import { memoryMonitor } from "./utils/memory-monitor";
import {
  markStartupFailure,
  markStartupSuccess,
  type StartupComponent,
} from "./utils/startup-state";
import { viewerMessageRepository } from "./services/viewer-message.repository";
import { revenueSyncQueue } from "./utils/revenue-sync-queue";
import { dataExportQueue } from "./utils/data-export-queue";
import {
  drainHeartbeatsForShutdown,
  initHeartbeatBufferWal,
  stopAcceptingHeartbeats,
} from "./modules/extension/heartbeat-ingest.service";
import { TokenStatus } from "./types/db-values";
import { readEnv } from "./config/env-schema";
import { assertWritableDirs, writableDirsToCheck } from "./utils/writable-dirs";

const PORT = readEnv("PORT"); // 不再直讀，env-schema 統一驗證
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

// 啟動看門狗門檻（與 Claude 辯論定值）。只標記 degraded 讓
// health 看得見、不中斷啟動；晚到成功 markStartupSuccess 清除。
// backgroundInit 合法上限約 warmup 22 秒＋initRedis 總時限 30 秒
// （新增）＋動態 import，2 分鐘只抓未知卡點（LOADING 已被
// 30 秒總時限封頂、觸發不到這支）。twitch init 路徑最壞為
// token 查詢／addUserForToken 逾時×3 attempt＋退避＋Helix
// healthCheck（own channel join 已移出 init、驗證成功
// 後非同步補做，不再擋看門狗），5 分鐘門檻覆蓋；分散式另有
// 協調器啟動逾時，頂滿可能短暫誤報、成功自動清除。eventsub 的 markAsReady 失敗路徑約 26 分鐘
// （5 attempt×undici 約 300 秒＋退避），10 分鐘讓它在連卡兩次時
// 先可見，單卡一次後成功（約 411 秒）不誤報。
const BACKGROUND_INIT_STUCK_MS = 2 * 60 * 1000;
const TWITCH_INIT_STUCK_MS = 5 * 60 * 1000;
const EVENTSUB_INIT_STUCK_MS = 10 * 60 * 1000;

/**
 * 啟動看門狗：到期先 markStartupFailure 讓公開 health degraded
 * 看得見，不強制中斷啟動。handle 收進 startupTimeoutHandles，
 * 關機 clearPendingStartupTasks 一併清掉；回傳冪等 disarm，
 * 各啟動流程 finally 呼叫（漏 disarm 會在成功後誤標 degraded
 * 且永不清除，測試以「成功後推進 30 分鐘仍乾淨」鎖住）。
 */
function armStartupWatchdog(component: StartupComponent, stuckMs: number): () => void {
  const handle = scheduleStartupTimeout(() => {
    markStartupFailure(component);
    logger.error(
      "Server",
      `${component} 啟動超過 ${Math.floor(stuckMs / 1000)} 秒未完成，` +
        "先標記 degraded（不中斷啟動，晚到成功會自動清除）；若持續發生請查 log 階段並考慮重啟"
    );
  }, stuckMs);
  let disarmed = false;
  return () => {
    if (disarmed) return;
    disarmed = true;
    clearTimeout(handle);
    startupTimeoutHandles.delete(handle);
  };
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

    const cronStarted = startAllJobs();
    jobsStarted = true;
    if (cronStarted) {
      logger.info("Server", "定時任務已啟動（含記憶體保護重試）");
    } else {
      // 多實例宣告拒絕 cron，不可再印「已啟動」誤導判讀
      logger.error("Server", "定時任務未啟動：多實例宣告下 cron 被拒絕（見 Jobs log）");
    }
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
  // 排水期限 8s < 強制退出 9.5s < Docker grace 10s，
  // 尾段（queues/disconnect/log）有緩衝不被同刻截斷。
  forceExitMs: SHUTDOWN_FORCE_EXIT_MS,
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
      { deadlineMs: SHUTDOWN_DEADLINE_MS }
    ),
});

// 註冊信號處理器與未捕獲錯誤處理（SIGTERM/SIGINT → 0、uncaughtException → 1）
registerShutdownProcessHandlers(process, shutdownTrigger.trigger);

// production 啟動前試寫狀態/匯出目錄：volume 權限未對齊 uid 1000
// 時直接退出讓部署回滾，不靜默降級（見 utils/writable-dirs）。
if (process.env.NODE_ENV === "production") {
  assertWritableDirs(writableDirsToCheck());
}

// listen 前啟用心跳 WAL 並復原遺留心跳，第一次 flush
// 的快照重寫才不會蓋掉舊資料。
initHeartbeatBufferWal();

httpServer.listen(PORT, "0.0.0.0", () => {
  logger.info("Server", `伺服器運行於 http://0.0.0.0:${PORT}`);
  logger.info("Server", `環境: ${process.env.NODE_ENV || "development"}`);

  // 記憶體監控改顯式啟動（原 import 時 production 自動啟動）。
  // 生產 15 秒、開發 60 秒，間隔與原行為相同。
  memoryMonitor.start(process.env.NODE_ENV === "production" ? 15000 : 60000);

  // 延遲初始化：使用 setImmediate 避免啟動時記憶體峰值
  // 先讓 Express 伺服器完全啟動，再逐步載入背景服務
  scheduleStartupImmediate(async () => {
    const disarmBackgroundWatchdog = armStartupWatchdog("backgroundInit", BACKGROUND_INIT_STUCK_MS);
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
      // initRedis 已加 30 秒總時限（見 redis-client）——Redis
      // 卡 LOADING 時 ready check 原本無總時限、connect() 不返回
      // 會擋住下方 jobs／Twitch／EventSub 排程且 health 看不到；
      // 逾時降級續行比照既有連不上 fallback，背景續連成功由
      // ready 事件恢復。Redis 降級不標 backgroundInit failure
      // （快取降級是既有模式，公開 health 不因此 degraded；
      // admin performance 的 circuit breaker stats 含 ready 旗標
      // 可分辨 LOADING 卡住）。啟動看門狗另覆蓋三元件慢/
      // 卡的可見性。後殘餘：IRC socket 已開但一直未註冊
      // （驗證成功事件不來）無自動恢復，靠 isUnavailable 可見；
      // 分散式單邊連不到 DB 時雙監聽持續到恢復後約 30 秒心跳
      // 判定遺失，訊息靠唯一鍵去重、heat/raid 推播不去重。
      const { initRedis } = await import("./utils/redis-client");
      await initRedis();

      // warmup/initRedis 進行中關機時，onStart 清 pending
      // 排程的當下後續 timer 還沒建立，不在這裡檢查就會在關機流程中又
      // 排下快取預熱、jobs、Twitch、EventSub 的啟動。
      if (shutdownTrigger.isShuttingDown()) {
        disarmBackgroundWatchdog();
        return;
      }

      // 排程補撈 DB 裡崩潰/部署遺留的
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
        const disarmTwitchWatchdog = armStartupWatchdog("twitch", TWITCH_INIT_STUCK_MS);
        try {
          logger.info("Server", "正在初始化 Twitch 服務...");
          // 先啟動協調器（分散式鎖心跳），自動 join 自己頻道才取得到鎖
          await chatListenerManager.start();
          await unifiedTwitchService.initialize();
          // auto-join 改由組合根顯式啟動（原 unified 內啟動）；
          // 初始化途中已關機就不排程，避免 stopAllJobs 後又被排上。
          if (!shutdownTrigger.isShuttingDown()) {
            startAutoJoinLiveChannelsJob();
          }
          logger.info("Server", "Twitch 服務初始化完成");
          markStartupSuccess("twitch");
        } catch (error) {
          logger.error("Server", "Twitch 服務初始化失敗", error);
          markStartupFailure("twitch");
        } finally {
          disarmTwitchWatchdog();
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
          // 每 attempt arm 看門狗——markAsReady 連卡兩次
          // （約 615 秒）先標 degraded，不等約 26 分鐘失敗路徑
          // 自己 throw；重試 attempt 已在失敗集合時再 arm 只多
          // 一筆 log，成功 markStartupSuccess 清除。
          const disarmEventSubWatchdog = armStartupWatchdog("eventsub", EVENTSUB_INIT_STUCK_MS);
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
          } finally {
            disarmEventSubWatchdog();
          }
        };
        scheduleStartupTimeout(() => void initEventSub(), eventsubDelay);
      } else {
        logger.info("Server", "EventSub 未啟用 (請設定 EVENTSUB_ENABLED=true 以啟用)");
      }

      // 排程全部排完即 backgroundInit 完成——看門狗曾觸發
      // 時晚到成功在此清除 degraded（以前成功從不 markSuccess，
      // 看門狗標記會永久殘留）。
      markStartupSuccess("backgroundInit");
      disarmBackgroundWatchdog();
    } catch (error) {
      logger.error("Server", "背景服務初始化失敗", error);
      markStartupFailure("backgroundInit");
      disarmBackgroundWatchdog();
    }
  });
});
