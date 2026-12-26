/**
 * Prisma 資料庫錯誤分類（第 2 輪審查 M5）。
 *
 * 用途：判斷一筆寫入失敗是「資料本身有問題（毒丸，可以丟棄）」還是
 * 「連線／暫時性問題（絕對不能丟，只能重排）」。
 *
 * 注意：專案用 Prisma 7 + `@prisma/adapter-pg`，driver adapter 路徑下的 raw
 * query 錯誤格式未在本環境以真實 PostgreSQL 驗證過。已知兩種可能形狀都支援：
 * (1) 舊引擎形狀：code=P2010 + meta.code=SQLSTATE；
 * (2) adapter 形狀：SQLSTATE 藏在 meta.driverAdapterError.cause.code，
 * 或直接映射成 P2002 等代碼。
 * 部署前請以真實 PostgreSQL 觸發 23505／22003／23503 與一次連線中斷，
 * 把 error.constructor.name、code、meta 記下來，確認實際格式後再調整。
 * 單元測試用手寫的 { code, meta: { code } } 寫不出這個差異，測不出來。
 */

/** 明確屬於資料錯誤的 Prisma 代碼（SQLSTATE 22／23 類）。 */
const DATA_ERROR_CODES = new Set([
  "P2000", // 值超出欄位長度（22001）
  "P2002", // 唯一約束違反（23505；adapter 會把 23505 映射成 P2002）
  "P2003", // 外鍵約束違反（23503）
  "P2004", // 約束違反
  "P2005", // 值無效
  "P2006", // 值無效
  "P2007", // 資料驗證錯誤
  "P2011", // 空值約束違反（23502）
  "P2012", // 缺少必要值
  "P2013", // 缺少必要參數
  "P2019", // 輸入錯誤
  "P2020", // 值超出範圍（22003）
  "P2023", // 資料不一致
]);

/** 從錯誤物件裡挖出 SQLSTATE（RL：含 adapter-pg 7.7 實際形狀）。ADU 起 export 供 viewer 摘要錯誤分類共用。 */
export function sqlStateCode(error: unknown): string | null {
  const e = error as {
    meta?: unknown;
    cause?: { code?: unknown; originalCode?: unknown };
    originalCode?: unknown;
  } | null;
  // DriverAdapterError 原樣拋出：error.cause.code / originalCode
  if (typeof e?.cause?.code === "string") return e.cause.code;
  if (typeof e?.cause?.originalCode === "string") return e.cause.originalCode;
  if (typeof e?.originalCode === "string") return e.originalCode;
  const meta = e?.meta;
  if (!meta || typeof meta !== "object") return null;
  const direct = (meta as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (
    meta as { driverAdapterError?: { cause?: { code?: unknown; originalCode?: unknown } } }
  ).driverAdapterError?.cause;
  if (typeof cause?.code === "string") return cause.code;
  if (typeof cause?.originalCode === "string") return cause.originalCode;
  return null;
}

/**
 * 是否為資料類錯誤（可據此認定毒丸）。
 * P2010（raw query 失敗）只有在 SQLSTATE 是 22（data exception）／23
 * （integrity constraint violation）類時才算資料錯誤；舊寫法看到 P20
 * 開頭就當資料錯誤，但 raw query 的失敗一律是 P2010、真正的 SQLSTATE 藏在
 * meta.code，所以死鎖、statement timeout、管理員關機、連線數爆掉都會被誤判。
 * 其餘一律視為 transient：P1xxx、P2024（連線池逾時）、P2028（transaction
 * 逾時）、P2034（寫入衝突）、非 Prisma 錯誤（pg ECONNREFUSED、RangeError、
 * TypeError 等）。
 */
export function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (code === "P2010") {
      const sqlState = sqlStateCode(error);
      // 第 6 輪審查 BY：54000（program_limit_exceeded，例如索引列超過 btree 大小
      // 上限）對同一筆資料重試永遠失敗，也算資料錯誤；否則單筆毒丸會被無限重排。
      return (
        sqlState !== null &&
        (sqlState.startsWith("22") || sqlState.startsWith("23") || sqlState === "54000")
      );
    }
    if (DATA_ERROR_CODES.has(code)) return true;
  }
  // RL：raw 查詢只有 originalCode 的形狀
  const sqlState = sqlStateCode(error);
  return (
    sqlState !== null &&
    (sqlState.startsWith("22") || sqlState.startsWith("23") || sqlState === "54000")
  );
}

/** 確定的基礎設施／連線類錯誤代碼：bisect 遇到就提早中止，不再往下拆。 */
const INFRASTRUCTURE_ERROR_CODES = new Set([
  "P1001", // 連不上資料庫伺服器
  "P1002", // 連線逾時
  "P1008", // 操作逾時
  "P1017", // 連線已關閉
  "P2024", // 連線池逾時
  "P2028", // 無法開始交易
  "P2037", // 連線數過多
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
]);

/**
 * pg-pool 取得連線逾時（第 6 輪審查 KR）：錯誤沒有 code，訊息固定為
 * "timeout exceeded when trying to connect"，adapter-pg 不會映射成
 * P2024 而是原樣丟出（可能再被 Prisma 包一層，故用 includes 比對）。
 * 這條訊息只可能是連線池問題、不可能是資料毒丸。
 */
export function isPoolAcquireTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.toLowerCase().includes("timeout exceeded when trying to connect") ||
      // SG：新建連線逾時同樣在 BEGIN 前（完整句比對，不放寬）
      error.message.toLowerCase().includes("connection terminated due to connection timeout"))
  );
}

/**
 * 是否為確定的基礎設施／連線類錯誤。
 * 未知錯誤（沒有錯誤碼）回傳 false：仍拆到單筆，這樣碰到沒有錯誤碼的毒丸時，
 * 同批的其他筆仍能寫入。例外是 pg-pool 取連線逾時（KR）：pool 滿時若不
 * 提早中止，bisect 會拆到單筆、每筆再等一次池逾時，長時間卡住 flush。
 */
export function isInfrastructureError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && INFRASTRUCTURE_ERROR_CODES.has(code)) return true;
  // YU：lock_timeout（55P03）整表被鎖時逐筆二分只會每筆再等一次
  // lock_timeout（200 筆約 399 次），必須提早中止。raw query 外層
  // code 是 P2010、SQLSTATE 藏在 meta/cause，故走 sqlStateCode；
  // 只認 55P03 不放寬其他 SQLSTATE（毒丸仍要拆到單筆）。
  if (code === "55P03" || sqlStateCode(error) === "55P03") return true;
  // ADP：statement_timeout（57014）同理，整批語句已被 DB 中止，
  // 逐筆二分只會每筆再等一輪逾時，必須提早中止。
  if (code === "57014" || sqlStateCode(error) === "57014") return true;
  return isPoolAcquireTimeout(error);
}

/** ADP：是否為 statement_timeout 中止（57014），供 db-retry 排除立即重試。 */
export function isStatementTimeoutError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "57014" || sqlStateCode(error) === "57014";
}

/** 取出錯誤的 code 字串（沒有就回傳 undefined），供 log 標註丟棄原因。 */
export function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * 可重試的暫時性錯誤代碼（連線類 + transaction 衝突/逾時）。
 * ADP：statement_timeout 啟用後 57014 列入 transient——語意是
 * 「可重排」：訊息 flush／watch-time 重算不消耗丟棄次數（DB 停滯
 * 數分鐘不該永久丟訊息）。但不可立即重試（剛砍掉的長語句馬上
 * 再跑只會再占一輪逾時），db-retry 預設 shouldRetry 已排除
 * 57014（isStatementTimeoutError）。pg_cancel_backend 也是此碼，
 * 人工取消後被重排一次可接受。
 */
const TRANSIENT_ERROR_CODES = new Set([
  ...INFRASTRUCTURE_ERROR_CODES,
  "P2028", // transaction 逾時/已關閉
  "P2034", // 寫入衝突/死鎖（Prisma 映射）
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "55P03", // lock_not_available（YU lock_timeout；該句確定未寫入，重試安全同死鎖）
  "57014", // query_canceled（ADP statement_timeout；可重排不可立即重試，見上）
  "57P03", // cannot_connect_now（DB 啟動/關機中）
  "57P01", // admin_shutdown
  "53300", // too_many_connections
  "ENQUEUE_FAILED", // job 入列失敗（Redis 連線類，sync-subscriptions 用）
]);

/**
 * 是否為可重試的暫時性 DB 錯誤（第 6 輪審查 HQ）。
 * 以 error.code / SQLSTATE 判斷為主；訊息比對只保留無 code 的
 * socket 類錯誤，不再用 "400"/"404" 等數字子字串（會誤判 P2002
 * 這類確定性錯誤、且漏掉 adapter-pg 改寫的 P1001/P1017/P1008）。
 */
export function isTransientDbError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) return true;
  const sqlState = sqlStateCode(error);
  if (sqlState !== null && TRANSIENT_ERROR_CODES.has(sqlState)) return true;
  if (isPoolAcquireTimeout(error)) return true;
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes("econnreset") ||
      msg.includes("etimedout") ||
      msg.includes("enotfound") ||
      msg.includes("eai_again") ||
      msg.includes("socket hang up") ||
      msg.includes("fetch failed") ||
      msg.includes("connection terminated") ||
      msg.includes("server has closed the connection") ||
      msg.includes("can't reach database server")
    );
  }
  return false;
}
