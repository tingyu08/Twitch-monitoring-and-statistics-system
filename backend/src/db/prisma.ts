import { PrismaClient } from "@prisma/client";
import { z } from "zod";

import { parseRawRows } from "./raw-rows";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { setupSlowQueryLogger } from "./slow-query-logger";
import { resolveJobPoolConfig, resolvePoolConfig } from "./pool-config";
import { RoutedPool } from "./routed-pool";
import { runWithBackgroundDb } from "./db-context";
import { logger } from "../utils/logger";
import { withTimeout } from "../utils/timeout.utils";
import { readEnv, validateEnv } from "../config/env-schema";

// deploy 換版前的一次性檢查容器只 require 本模組，
// 在此驗證已宣告變數，壞值在換版前就擋下、舊容器不動。
// 警告由 env.ts 啟動時統一印出，這裡不重複。
validateEnv();

// 使用單例模式確保只有一個 Prisma Client 實例
declare global {
  var prisma: PrismaClient | undefined;
}

// 取得資料庫 URL（必須設定 DATABASE_URL 環境變數）
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL 環境變數未設定，請設定 PostgreSQL 連線字串");
}

/**
 * 給 log 用的連線目標描述：只有主機、埠與資料庫名稱，不含帳號、密碼與查詢參數
 */
export function describeDatabaseTarget(url: string): string {
  try {
    const parsed = new URL(url);
    const database = parsed.pathname.replace(/^\//, "");
    return `PostgreSQL @ ${parsed.hostname}:${parsed.port || "5432"}/${database}`;
  } catch {
    return "PostgreSQL @ (無法解析的連線字串)";
  }
}

logger.info("Prisma", `資料庫: ${describeDatabaseTarget(databaseUrl)}`);

if (process.env.NODE_ENV === "development") {
  const safeUrl = databaseUrl.replace(/:\/\/[^@]+@/, "://***@");
  logger.debug("Prisma", `databaseUrl = ${safeUrl}`);
}

// 連線池必須有取得連線逾時，否則池滿時查詢無限排隊
// 主池（互動/API/即時 job）與批次 job 池分離，
// 單一 PrismaClient 以 RoutedPool 依 ALS context 路由（db-context）。
// 總連線上限 = DB_POOL_MAX + DB_JOB_POOL_MAX（預設 10+6=16），
// 分池只隔離連線、不隔離 DB 的 CPU/IO。子池 error 必須各自掛
// listener：adapter 掛在 RoutedPool 本體的 listener 收不到子池事件，
// idle client 錯誤無 listener 會讓 process 崩潰。
const mainPool = new pg.Pool({ connectionString: databaseUrl, ...resolvePoolConfig() });
const jobPool = new pg.Pool({ connectionString: databaseUrl, ...resolveJobPoolConfig() });
mainPool.on("error", (error) => logger.error("Prisma", "主連線池 idle client 錯誤", error));
jobPool.on("error", (error) => logger.error("Prisma", "job 連線池 idle client 錯誤", error));
const adapter = new PrismaPg(new RoutedPool(mainPool, jobPool), { disposeExternalPool: true });

// DB session 時區必須是 UTC。schema 的 DateTime 欄位是
// `timestamp(3)`（無時區），多處 raw SQL 用 `::timestamptz` 與 `CURRENT_TIMESTAMP`
// 寫入，轉換依賴 session TimeZone；Prisma Client 寫的是 UTC 時刻值，兩邊會漂移。
// 固定方式是資料庫角色預設值（見 prisma/legacy-manual-sql/manual_20261211_db_session_timezone_utc.sql），
// 不是連線字串的 `options=-c TimeZone=UTC`（會被 PgBouncer 拒絕或靜默忽略）。
// warmupConnection 會檢查 session 時區，不是 UTC 時寫 error log（見 checkSessionTimeZone）。

const prismaOptions: ConstructorParameters<typeof PrismaClient>[0] = {
  adapter,
  transactionOptions: { maxWait: 6000 },
  log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
};

const basePrisma = global.prisma || new PrismaClient(prismaOptions);

const SLOW_QUERY_THRESHOLD_MS = readEnv("SLOW_QUERY_THRESHOLD_MS");
export const prisma = setupSlowQueryLogger(basePrisma, SLOW_QUERY_THRESHOLD_MS);

if (process.env.NODE_ENV !== "production") {
  global.prisma = prisma;
}

// 連線狀態追蹤
let isConnectionWarmed = false;
let keepAliveStarted = false;
let shutdownHooksRegistered = false;
let warmupPromise: Promise<boolean> | null = null;

/**
 * 檢查目前 DB session 的時區是否為 UTC。
 *
 * raw SQL 的 `::timestamptz` 與 `CURRENT_TIMESTAMP` 寫入
 * `timestamp(3)` 欄位時依賴 session TimeZone；Prisma Client 寫的是 UTC 時刻值，
 * 兩邊漂移會變成同一天的兩個 row。角色預設值（見 migration）是真正的修復，
 * 這裡只是啟動時的哨兵：不是 UTC 時寫 error log，但不讓預熱失敗（連線本身
 * 是通的，擋預熱只會讓 update-live-status 停擺）。永遠不丟錯。
 */
async function checkSessionTimeZone(): Promise<void> {
  try {
    const rows = parseRawRows(
      "session-timezone",
      z.object({ timezone: z.string().exactOptional() }),
      await prisma.$queryRaw`
        SELECT current_setting('TimeZone') AS timezone
      `
    );
    const timezone = Array.isArray(rows) ? rows[0]?.timezone : undefined;
    if (typeof timezone !== "string") {
      logger.debug("Prisma", "無法讀取 session TimeZone，跳過檢查");
      return;
    }
    if (timezone !== "UTC" && timezone !== "Etc/UTC") {
      logger.error(
        "Prisma",
        `DB session 時區是 ${timezone}，不是 UTC：raw SQL 的 ::timestamptz / CURRENT_TIMESTAMP ` +
          `寫入 timestamp(3) 欄位時會與 Prisma Client 寫的 UTC 時刻值漂移。請套用 ` +
          `prisma/legacy-manual-sql/manual_20261211_db_session_timezone_utc.sql（ALTER ROLE 設定時區）`
      );
    }
  } catch (error) {
    logger.debug("Prisma", "檢查 session TimeZone 時失敗，跳過檢查", error);
  }
}

/**
 * 預熱資料庫連線
 * 在應用啟動時調用，避免 Job 執行時冷啟動超時
 */
export async function warmupConnection(maxRetries = 3, timeoutMs = 15000): Promise<boolean> {
  if (isConnectionWarmed) {
    logger.info("Prisma", "連線已預熱，跳過");
    return true;
  }

  if (warmupPromise) {
    logger.info("Prisma", "連線預熱進行中，等待既有任務完成");
    return warmupPromise;
  }

  warmupPromise = (async () => {
    logger.info("Prisma", "開始預熱連線...");

    // keep-alive 不管預熱成不成功都要跑。以前只在預熱成功
    // 時啟動，預熱失敗就永遠沒人再試，isConnectionWarmed 卡在 false 直到
    // 重啟；keep-alive 的 ping 成功時會自己把 isConnectionWarmed 翻回 true。
    startConnectionKeepAlive();

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      let timeoutTimer: NodeJS.Timeout | null = null;
      try {
        const result = await Promise.race([
          prisma.$queryRaw`SELECT 1 as ping`,
          new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(
              () => reject(new Error(`連線超時 (${timeoutMs}ms)`)),
              timeoutMs
            );
            if (timeoutTimer.unref) {
              timeoutTimer.unref();
            }
          }),
        ]);

        if (result) {
          isConnectionWarmed = true;
          registerShutdownHooks();
          logger.info("Prisma", `連線預熱成功 (第 ${attempt} 次嘗試)`);
          // 啟動時檢查 session 時區（best-effort，見上）。
          // 此查詢原本無逾時，卡住時 warmupPromise 永不清除——
          // server 背景 init（Redis、jobs、Twitch、EventSub 排程）全擋在
          // 後面，keep-alive ping 失敗把 isConnectionWarmed 翻回 false
          // 後，update-live-status 每輪又接到同一個卡死的 promise。
          // DB 層 timeout 救不了：SELECT current_setting 不取表鎖
          // （lock_timeout 無效）、非交易（idle_in_transaction 無效）、
          // statement_timeout 主池 60s 救不了 5 秒內的停滯、池取得逾時
          // 只管取連線不管已取得後回應停滯。故呼叫點包 5 秒逾時
          // （ping 剛成功、查詢本身 trivial，5 秒已是病態上限；固定值
          // 不隨 timeoutMs 放大）。包整個函式而非內層查詢：被放棄的
          // 檢查晚到仍會記非 UTC 的 error log。就地 catch 不可省——
          // 漏接會被外層當 ping 失敗重試、甚至回 false，改掉 best-effort
          // 語意（哨兵失敗不擋預熱，擋了只會讓 update-live-status
          // 停擺；fail-fast 不採）。逾時記 warn：production 預設
          // info 等級，debug 看不到。被放棄查詢仍占一條池連線直到
          // DB／網路自行結束，晚到 rejection 由 Promise.race 的
          // handler 接住、不會 unhandled。
          try {
            await withTimeout(checkSessionTimeZone(), 5000, "checkSessionTimeZone timed out");
          } catch (error) {
            logger.warn(
              "Prisma",
              "檢查 session TimeZone 逾時，跳過檢查（連線本身已預熱成功）",
              error
            );
          }
          // job 池也預熱一次（部署健康檢查只看主池，批次 job
          // 最早數分鐘後才跑，job 池設定錯誤要提早在 log 露出來）。
          // 失敗只記 log、不擋預熱成功（主池已通）。
          try {
            await withTimeout(
              runWithBackgroundDb(() => prisma.$queryRaw`SELECT 1 as ping`),
              5000,
              "job pool warmup timed out"
            );
          } catch (error) {
            logger.warn("Prisma", "job 連線池預熱失敗（主池正常，批次 job 可能受影響）", error);
          }
          return true;
        }
      } catch (error) {
        logger.warn(
          "Prisma",
          `連線預熱失敗 (${attempt}/${maxRetries}): ${error instanceof Error ? error.message : error}`
        );

        if (attempt < maxRetries) {
          // 指數退避：1s, 2s, 4s...
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
          logger.info("Prisma", `等待 ${delay}ms 後重試...`);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      } finally {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
      }
    }

    logger.error("Prisma", `連線預熱失敗，已重試 ${maxRetries} 次`);
    return false;
  })();

  try {
    return await warmupPromise;
  } finally {
    warmupPromise = null;
  }
}

function startConnectionKeepAlive(): void {
  if (keepAliveStarted) {
    return;
  }

  const keepAliveMinutes = readEnv("PRISMA_KEEP_ALIVE_MINUTES");
  const keepAliveTimeoutMs = readEnv("PRISMA_KEEP_ALIVE_TIMEOUT_MS");
  const intervalMs = Math.max(1, keepAliveMinutes) * 60 * 1000;

  // setInterval callback 型別為 void，async 函式直接傳入是
  // misused-promise；抽具名函式 void 呼叫，內部 try/catch/finally 已全接。
  const keepAlivePing = async (): Promise<void> => {
    let timeoutTimer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        prisma.$queryRaw`SELECT 1 as ping`,
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(
            () => reject(new Error(`keep-alive timeout (${keepAliveTimeoutMs}ms)`)),
            keepAliveTimeoutMs
          );
          if (timeoutTimer.unref) {
            timeoutTimer.unref();
          }
        }),
      ]);
      // ping 成功：若先前曾因失敗設為 false，在此恢復連線就緒狀態
      if (!isConnectionWarmed) {
        isConnectionWarmed = true;
        logger.info("Prisma", "keep-alive ping 恢復成功，連線已重新就緒");
      }
    } catch (error) {
      isConnectionWarmed = false;
      logger.warn(
        "Prisma",
        `keep-alive ping failed: ${error instanceof Error ? error.message : error}`
      );
    } finally {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
    }
  };

  const timer = setInterval(() => {
    void keepAlivePing();
  }, intervalMs);

  if (timer.unref) {
    timer.unref();
  }

  keepAliveStarted = true;
}

function registerShutdownHooks(): void {
  if (shutdownHooksRegistered) {
    return;
  }

  const gracefulDisconnect = async () => {
    try {
      await prisma.$disconnect();
    } catch (error) {
      logger.warn("Prisma", `disconnect failed: ${error instanceof Error ? error.message : error}`);
    }
  };

  // 只保留 beforeExit，避免與 server.ts 的 SIGINT/SIGTERM 優雅關閉流程互相競態。
  // beforeExit handler 型別為 void，gracefulDisconnect 內部已 catch。
  process.once("beforeExit", () => {
    void gracefulDisconnect();
  });
  shutdownHooksRegistered = true;
}

/**
 * 檢查連線是否已預熱
 */
export function isConnectionReady(): boolean {
  return isConnectionWarmed;
}

// 連線健康度追蹤
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * 連線健康檢查 (帶背壓治理)
 * - 成功: 重置失敗計數器
 * - 連續失敗超過閾值: 觸發重連 warmup 並加入指數退避
 */
export async function healthCheck(): Promise<{ healthy: boolean; latencyMs: number }> {
  const start = Date.now();
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1 as ping`,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("health check timeout")), 5000)
      ),
    ]);
    const latencyMs = Date.now() - start;
    consecutiveFailures = 0;

    if (latencyMs > 3000) {
      logger.warn("Prisma", `Health check slow: ${latencyMs}ms`);
    }
    return { healthy: true, latencyMs };
  } catch (error) {
    consecutiveFailures++;
    const latencyMs = Date.now() - start;
    logger.warn(
      "Prisma",
      `Health check failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ${
        error instanceof Error ? error.message : error
      }`
    );

    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      logger.error("Prisma", "連續健康檢查失敗，嘗試重新預熱連線...");
      isConnectionWarmed = false;
      // 指數退避重連
      const backoffMs = Math.min(
        1000 * Math.pow(2, consecutiveFailures - MAX_CONSECUTIVE_FAILURES),
        10000
      );
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      await warmupConnection(2, 10000);
    }

    return { healthy: false, latencyMs };
  }
}

export default prisma;
