/**
 * 優雅關閉流程（第 3 輪審查 H4）。
 *
 * 從 server.ts 抽出來的線性 async 流程，方便單元測試（server.ts 只留
 * isShuttingDown 檢查、強制退出計時器與 process.exit）。
 *
 * 順序：停定時任務 → 斷聊天 → 開始關 HTTP（先拿 promise）→ 斷 WebSocket
 *（io.close 也會關 HTTP server，解除 close 的等待）→ 排乾訊息 buffer →
 * 關 queues → 等 HTTP 關完（剩下的時間內）→ 斷殘留連線 → 斷 DB。
 * 任何一步失敗都記錄下來繼續走，不讓單一步驟卡住整個關閉。
 */
import type { Server } from "http";
import { logger } from "./utils/logger";

export interface ShutdownDeps {
  /** 關機一開始就停止接受新心跳（extension controller）。 */
  stopAcceptingHeartbeats: () => void;
  /** 停掉所有 cron（./jobs 的 stopAllJobs）。 */
  stopAllJobs: () => void;
  /** 斷開聊天監聽（ChatListenerManager.shutdown）。 */
  shutdownChat: () => Promise<void>;
  httpServer: Server;
  /** 斷開 WebSocket（WebSocketGateway.shutdown，內含 io.close()）。 */
  shutdownGateway: () => Promise<void>;
  /** 排乾訊息 buffer，超過期限回傳丟棄數。 */
  drainMessages: (deadlineMs: number) => Promise<{ dropped: number }>;
  /** 排乾 extension 心跳 buffer，超過期限回傳丟棄數。 */
  drainHeartbeats: (deadlineMs: number) => Promise<{ dropped: number }>;
  /** 關掉 queue workers。 */
  shutdownQueues: () => Promise<void>;
  /** 斷開 Prisma。 */
  disconnectPrisma: () => Promise<void>;
}

export interface ShutdownStep {
  step: string;
  ok: boolean;
  detail?: string;
}

const DEFAULT_DEADLINE_MS = 10000;
/** 關機後段（queues + 等 HTTP + 斷 DB）保留的時間。 */
const SHUTDOWN_TAIL_RESERVE_MS = 1500;
/** 等 HTTP 關完之前，留給最後斷 DB 的時間。 */
const PRISMA_DISCONNECT_RESERVE_MS = 500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runGracefulShutdown(
  deps: ShutdownDeps,
  opts: { deadlineMs?: number } = {}
): Promise<{ steps: ShutdownStep[] }> {
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const startedAt = Date.now();
  const steps: ShutdownStep[] = [];
  const record = (step: string, ok: boolean, detail?: string) => {
    steps.push({ step, ok, detail });
    if (ok) {
      logger.info("Server", `優雅關閉：${step}完成${detail ? `（${detail}）` : ""}`);
    } else {
      logger.error("Server", `優雅關閉：${step}失敗${detail ? `（${detail}）` : ""}`);
    }
  };
  const errorDetail = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

  // 0. 先停止接受新心跳。已建立的 keep-alive 連線在後續步驟期間仍可能
  // 送進請求；回 503 讓 extension pending 重試，避免回 200 後遺失。
  try {
    deps.stopAcceptingHeartbeats();
    record("stop-heartbeats", true);
  } catch (error) {
    record("stop-heartbeats", false, errorDetail(error));
  }

  // 1. 停定時任務，不再產生新工作。
  try {
    deps.stopAllJobs();
    record("stop-jobs", true);
  } catch (error) {
    record("stop-jobs", false, errorDetail(error));
  }

  // 2. 斷聊天，不再收新訊息。
  try {
    await deps.shutdownChat();
    record("stop-chat", true);
  } catch (error) {
    record("stop-chat", false, errorDetail(error));
  }

  // 3. 開始關 HTTP：先拿 promise，不等它——Socket.IO 連線還開著，
  // close 的 callback 現在不會跑，要等第 4 步斷掉 socket 才會完成。
  const httpClosed = new Promise<void>((resolve) => {
    deps.httpServer.close(() => resolve());
  });

  // 4. 斷 WebSocket。io.close() 會斷開所有 socket 並關掉 HTTP server，
  // 解除第 3 步的等待。
  try {
    await deps.shutdownGateway();
    record("close-websocket", true);
  } catch (error) {
    record("close-websocket", false, errorDetail(error));
  }

  // 5. 並行排乾訊息與心跳 buffer，共用同一絕對期限（開始時間 + 總期限
  // − 後段保留）；drain 自己跑超過時用 race 放行（強制退出計時器是最後
  // 防線），但 $disconnect 一定會跑到。
  const drainBudgetMs = Math.max(
    0,
    startedAt + deadlineMs - SHUTDOWN_TAIL_RESERVE_MS - Date.now()
  );
  const drainResults = await Promise.race([
    Promise.allSettled([deps.drainMessages(drainBudgetMs), deps.drainHeartbeats(drainBudgetMs)]),
    sleep(drainBudgetMs).then((): null => null),
  ]);
  if (drainResults === null) {
    record("drain-messages", false, "超過排水期限，繼續關閉");
    record("drain-heartbeats", false, "超過排水期限，繼續關閉");
  } else {
    const [messageResult, heartbeatResult] = drainResults;
    // 第 6 輪審查 BQ：丟棄資料是資料遺失，不能記 INFO 且標 ok——dropped > 0
    // 時標 ok:false，由 record 以 error 等級記錄。
    if (messageResult.status === "fulfilled") {
      const { dropped } = messageResult.value;
      record(
        "drain-messages",
        dropped === 0,
        dropped > 0 ? `期限內丟棄 ${dropped} 筆訊息` : undefined
      );
    } else {
      record("drain-messages", false, errorDetail(messageResult.reason));
    }
    if (heartbeatResult.status === "fulfilled") {
      const { dropped } = heartbeatResult.value;
      record(
        "drain-heartbeats",
        dropped === 0,
        dropped > 0 ? `期限內丟棄 ${dropped} 筆心跳` : undefined
      );
    } else {
      record("drain-heartbeats", false, errorDetail(heartbeatResult.reason));
    }
  }

  // 6. 關 queue workers。第 6 輪審查 BI：必須有期限，worker.close()
  // 等進行中 job 或 Redis 斷線時可能卡住，讓 force-exit 以 exit(1)
  // 結束、Prisma disconnect 跑不到。預算為尾段保留扣掉 DB 保留。
  const queueBudgetMs = Math.max(
    0,
    startedAt + deadlineMs - PRISMA_DISCONNECT_RESERVE_MS - Date.now()
  );
  try {
    const queueResult = await Promise.race([
      deps.shutdownQueues().then((): "done" => "done"),
      sleep(queueBudgetMs).then((): "timeout" => "timeout"),
    ]);
    if (queueResult === "timeout") {
      record("shutdown-queues", false, "超過關閉期限，繼續關閉");
    } else {
      record("shutdown-queues", true);
    }
  } catch (error) {
    record("shutdown-queues", false, errorDetail(error));
  }

  // 7. 等 HTTP 關完（剩下的時間內），再斷殘留連線。closeAllConnections
  // 只在這裡用——一開始就斷會殺掉飛行中的請求；Node 19 起 close()
  // 本來就會關掉閒置 keep-alive，真正的 blocker 是 WebSocket，已在
  // 第 4 步處理。
  const httpWaitMs = Math.max(
    0,
    startedAt + deadlineMs - PRISMA_DISCONNECT_RESERVE_MS - Date.now()
  );
  await Promise.race([httpClosed, sleep(httpWaitMs)]);
  try {
    deps.httpServer.closeAllConnections();
    record("close-all-connections", true);
  } catch (error) {
    record("close-all-connections", false, errorDetail(error));
  }

  // 8. 斷 DB。放在最後——飛行中的 HTTP handler 到這裡都還可能在用 Prisma。
  try {
    await deps.disconnectPrisma();
    record("disconnect-prisma", true);
  } catch (error) {
    record("disconnect-prisma", false, errorDetail(error));
  }

  return { steps };
}

/**
 * 第 6 輪審查 BQ：關機觸發器（從 server.ts 抽出，方便測試 exit code）。
 *
 * 以前 uncaughtException 也走同一條 gracefulShutdown，關完一律 exit(0)，
 * process manager / Docker 會把崩潰當成正常結束（restart: on-failure 不重啟、
 * 監控看不到異常）。現在由呼叫端帶 exitCode：SIGTERM/SIGINT 為 0、
 * uncaughtException 為 1；關機流程失敗或超時一律 1。
 */
export interface GracefulShutdownTriggerDeps {
  /** 第一次觸發時、開始關機前呼叫（例如清掉延遲啟動的 timer）。 */
  onStart?: () => void;
  run: () => Promise<unknown>;
  exit: (code: number) => void;
  forceExitMs: number;
}

export function createGracefulShutdownTrigger(deps: GracefulShutdownTriggerDeps): {
  trigger: (signal: string, exitCode?: number) => void;
  isShuttingDown: () => boolean;
} {
  let shuttingDown = false;

  const trigger = (signal: string, exitCode: number = 0): void => {
    if (shuttingDown) {
      console.log(`⚠️ 已經在關閉中，忽略 ${signal}`);
      return;
    }
    shuttingDown = true;
    console.log(`\n🛑 收到 ${signal}，開始優雅關閉...`);

    deps.onStart?.();

    const forceExitTimeout = setTimeout(() => {
      console.log(`⚠️ 強制關閉（超時 ${Math.round(deps.forceExitMs / 1000)} 秒）`);
      deps.exit(1);
    }, deps.forceExitMs);

    deps
      .run()
      .then(() => {
        clearTimeout(forceExitTimeout);
        console.log(`🏁 優雅關閉完成（exit ${exitCode}）`);
        deps.exit(exitCode);
      })
      .catch((error: unknown) => {
        console.error("❌ 優雅關閉失敗", error);
        clearTimeout(forceExitTimeout);
        deps.exit(1);
      });
  };

  return { trigger, isShuttingDown: () => shuttingDown };
}

/**
 * 第 6 輪審查 BQ：註冊程序層級的關機訊號。正常停止訊號以 0 結束，
 * 未捕獲例外以 1 結束（unhandledRejection 維持只記錄、不關閉）。
 */
export function registerShutdownProcessHandlers(
  proc: Pick<NodeJS.Process, "on">,
  trigger: (signal: string, exitCode?: number) => void
): void {
  proc.on("SIGTERM", () => trigger("SIGTERM", 0));
  proc.on("SIGINT", () => trigger("SIGINT", 0));
  proc.on("uncaughtException", (error: Error) => {
    logger.error("Server", "未捕獲的例外", error);
    trigger("uncaughtException", 1);
  });
  proc.on("unhandledRejection", (reason: unknown) => {
    logger.error("Server", "未處理的 Promise 拒絕", reason);
    // 不關閉，只記錄
  });
}
