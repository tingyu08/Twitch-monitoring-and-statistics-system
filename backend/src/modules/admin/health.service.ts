/**
 * Health DB 檢查（第 6 輪審查 AAC 自 health.routes 抽出，ARC-1 殘餘）
 *
 * 快取狀態、single-flight 與查詢一起搬，routes 只做 HTTP。行為與
 * 搬移前逐字對應：成功快取 30 秒（戳記=檢查開始時刻）、失敗快取
 * 5 秒（戳記=失敗當下時刻，兩者不可互換——DB 卡滿 5 秒才失敗時
 * 用開始時刻會讓失敗快取一寫入就過期）、併發共用同一個 in-flight
 * promise、5 秒逾時、production 未套用 migration 視為不健康。
 */

import { prisma } from "../../db/prisma";
import { getPendingMigrations } from "../../utils/migration-guard";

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

/**
 * 直接查 DB（不讀寫成功/失敗快取戳記），/detailed 用這支：管理員
 * 端點要即時狀態，且不得污染公開探針的快取節奏。與公開探針共用
 * single-flight。失敗（含逾時、pending migration）一律 throw。
 *
 * 注意：in-flight 的檢查與賦值必須在同一同步段完成（本函式內
 * 不可加 await），併發呼叫才會合併成一次查詢。
 */
export function runDbCheck(): Promise<void> {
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

export type DbHealthCheckResult =
  { status: "healthy"; cached: boolean } | { status: "unhealthy"; cached: true };

/**
 * 公開探針 GET /api/health 用的帶快取檢查。
 *
 * 快取內的失敗以回傳值表示（unhealthy + cached:true），不會
 * throw——呼叫端必須檢查 status，只寫 try/catch 會把 DB 掛掉
 * 誤讀成 healthy。新鮮失敗才 throw 原始 error（呼叫端記 log），
 * 快取失敗不重複記 log。
 *
 * 呼叫 runDbCheck 前不可 await：快取判斷與 single-flight 的
 * 檢查/賦值須在同一同步段完成，併發請求才同步合併成一次查詢。
 */
export async function checkDbHealthWithCache(): Promise<DbHealthCheckResult> {
  const now = Date.now();

  // 失敗結果快取 5 秒，期間直接回 unhealthy 不打 DB
  if (!lastDbCheckSuccess && now - lastDbCheckTime < DB_CHECK_FAILURE_CACHE_MS) {
    return { status: "unhealthy", cached: true };
  }

  // 如果快取還有效，使用快取結果
  if (now - lastDbCheckTime < DB_CHECK_CACHE_MS && lastDbCheckSuccess) {
    return { status: "healthy", cached: true };
  }

  try {
    await runDbCheck();
  } catch (error) {
    lastDbCheckSuccess = false;
    // 失敗戳記用失敗當下時刻，不可用入口的 now（見檔頭說明）
    lastDbCheckTime = Date.now();
    throw error;
  }

  // 更新快取（戳記=檢查開始時刻 now，與搬移前 handler 相同）
  lastDbCheckTime = now;
  lastDbCheckSuccess = true;

  return { status: "healthy", cached: false };
}
