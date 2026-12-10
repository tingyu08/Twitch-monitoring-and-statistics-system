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
  /** 停掉所有 cron（./jobs 的 stopAllJobs）。 */
  stopAllJobs: () => void;
  /** 斷開聊天監聽（ChatListenerManager.shutdown）。 */
  shutdownChat: () => Promise<void>;
  httpServer: Server;
  /** 斷開 WebSocket（WebSocketGateway.shutdown，內含 io.close()）。 */
  shutdownGateway: () => Promise<void>;
  /** 排乾訊息 buffer，超過期限回傳丟棄數。 */
  drainMessages: (deadlineMs: number) => Promise<{ dropped: number }>;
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

  // 5. 排乾訊息 buffer。絕對期限 = 開始時間 + 總期限 − 後段保留；
  // drain 自己跑超過時用 race 放行（強制退出計時器是最後防線），
  // 但 $disconnect 一定會跑到。
  const drainBudgetMs = Math.max(
    0,
    startedAt + deadlineMs - SHUTDOWN_TAIL_RESERVE_MS - Date.now()
  );
  try {
    const drainResult = await Promise.race([
      deps.drainMessages(drainBudgetMs),
      sleep(drainBudgetMs).then(() => ({ dropped: -1, timedOut: true as const })),
    ]);
    if ("timedOut" in drainResult) {
      record("drain-messages", false, "超過排水期限，繼續關閉");
    } else if (drainResult.dropped > 0) {
      record("drain-messages", true, `期限內丟棄 ${drainResult.dropped} 筆訊息`);
    } else {
      record("drain-messages", true);
    }
  } catch (error) {
    record("drain-messages", false, errorDetail(error));
  }

  // 6. 關 queue workers。
  try {
    await deps.shutdownQueues();
    record("shutdown-queues", true);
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
