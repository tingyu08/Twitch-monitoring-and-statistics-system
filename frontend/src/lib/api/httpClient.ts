/**
 * 統一的 HTTP 請求客戶端
 * 處理認證標頭、錯誤處理和請求日誌
 */

import type { components } from "./openapi-types";
import { resolveServerBackendUrl, warnMissingBackendUrlOnce } from "../backend-url";

// 瀏覽器端使用同網域 /api，由 Next.js rewrite 轉發
// 伺服器端才使用完整後端 URL（AER #61：統一解析順序見 lib/backend-url）
export function resolveApiBaseUrl(isBrowser = typeof window !== "undefined"): string {
  if (isBrowser) {
    return "";
  }

  const backendUrl = resolveServerBackendUrl();
  if (backendUrl === null) {
    warnMissingBackendUrlOnce("httpClient server");
    return "";
  }
  return backendUrl;
}

const API_BASE_URL = resolveApiBaseUrl();

// 開發環境日誌記錄器
const apiLogger = {
  info: (...args: unknown[]) => {
    if (process.env.NODE_ENV === "development") {
      console.log("[API]", ...args);
    }
  },
  warn: (...args: unknown[]) => {
    /* istanbul ignore next */
    if (process.env.NODE_ENV === "development") {
      console.warn("[API]", ...args);
    }
  },
  error: (...args: unknown[]) => {
    if (process.env.NODE_ENV === "development") {
      console.error("[API]", ...args);
    }
  },
};

interface RequestOptions<T = unknown> extends RequestInit {
  timeout?: number;
  skipAuth?: boolean; // 是否跳過自動添加 Authorization 標頭
  silentStatuses?: number[];
  /**
   * 第 6 輪審查 WJ（TYP-4）：成功回應的執行期形狀守衛。frontend 無 zod
   * 且不為此加相依，auth/隱私端點以手寫型別守衛傳入；不通過丟
   * code=INVALID_RESPONSE 的 HttpClientError（status 用實際 status，
   * 形狀不符是合約錯誤、重試不會好，不合成 5xx 免得 AuthContext
   * 把確定性錯誤當暫時性卡在 authUnknown）。
   */
  validate?: (data: unknown) => data is T;
}

export class HttpClientError extends Error {
  status: number;
  /** 第 6 輪審查 CH N1：429 時後端 Retry-After 換算的毫秒數（無或無法解析為 undefined） */
  retryAfterMs?: number;
  /** 後端錯誤 body 的 code（如 TWITCH_REAUTH_REQUIRED），呼叫端據此分流訊息。 */
  code?: string;
  /** 後端錯誤 body 的 details（形狀依端點而定）。 */
  details?: unknown;
  /** HTTP statusText，保留給需要顯示「Error 500: ...」的既有畫面。 */
  statusText?: string;

  constructor(
    message: string,
    status: number,
    retryAfterMs?: number,
    extra?: { code?: string; details?: unknown; statusText?: string }
  ) {
    super(message);
    this.name = "HttpClientError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.code = extra?.code;
    this.details = extra?.details;
    this.statusText = extra?.statusText;
  }
}

/**
 * 第 6 輪審查 VV（ERR-4）：請求逾時帶 code 供 UI 在地化
 * （useApiErrorMessage），但刻意不繼承 HttpClientError、不帶 status：
 * AuthContext 對 HttpClientError 只認 5xx/429 為暫時錯誤，逾時改型別
 * 會讓 getMe 逾時被當登出；useChartData 對 4xx 不重試，帶 408 也會
 * 改變重試行為。AET（#70）：流程只認 code，message 只呈現。
 */
export class RequestTimeoutError extends Error {
  readonly code = "REQUEST_TIMEOUT";

  constructor() {
    super("Request timed out. Server may be starting up, please try again.");
    this.name = "RequestTimeoutError";
  }
}

/** 第 6 輪審查 CH N1：Retry-After 可為秒數或 HTTP-date，換算成毫秒。 */
export function parseRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  // HTTP-date 一定含英文字（星期 / 月份 / GMT）；V8 的 Date.parse 會把 "-5" 當年份
  if (!/[A-Za-z]/.test(trimmed)) {
    return undefined;
  }
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * 第 6 輪審查 CF：後端錯誤回應多為 `{ error }`（AppError、rate limit、驗證失敗），
 * 少數用 `{ message }`；以前只讀 message，使用者只看到 "Request failed with status N"。
 * 改為優先 error、其次 message。429 的後端訊息是英文技術字串，改用本地化訊息。
 *
 * i18n 位置：httpClient 不在 React 樹內，無法用 useTranslations，若匯入 messages/*.json
 * 會把整份翻譯打進 client bundle；message 本身只就近本地化 429（小對照表，
 * 語系依網址第一段判斷，localePrefix 為 as-needed，沒有前綴即預設 zh-TW）。
 * 第 6 輪審查 VV（ERR-4）：畫面顯示改由 useApiErrorMessage 依
 * HttpClientError.code / status 對應 messages 的 error.api 翻譯，
 * message 保留給 log 與既有斷言，不再直接顯示給使用者。
 */
const RATE_LIMITED_MESSAGES = {
  "zh-TW": "請求過於頻繁，請稍後再試。",
  en: "Too many requests. Please try again later.",
} as const;

function currentLocale(): keyof typeof RATE_LIMITED_MESSAGES {
  if (typeof window === "undefined") {
    return "zh-TW";
  }
  const firstSegment = window.location.pathname.split("/")[1];
  return firstSegment === "en" ? "en" : "zh-TW";
}

export function resolveErrorMessage(data: unknown, status: number): string {
  if (status === 429) {
    return RATE_LIMITED_MESSAGES[currentLocale()];
  }
  if (data && typeof data === "object") {
    const { error, message } = data as { error?: unknown; message?: unknown };
    if (typeof error === "string" && error.trim()) {
      return error;
    }
    if (typeof message === "string" && message.trim()) {
      return message;
    }
  }
  return `Request failed with status ${status}`;
}

/** WJ（TYP-4）：application/json 與 +json 後綴型別（如 application/problem+json）。 */
function isJsonContentType(contentType: string | null | undefined): boolean {
  return (
    !!contentType && (contentType.includes("application/json") || contentType.includes("+json"))
  );
}

/**
 * Session refresh（第 4 輪審查 AD）：auth_token cookie 只有 1 小時，
 * refresh_token 7 天，但以前前端從不呼叫 /api/auth/refresh，登入約
 * 1 小時後整個 session 失效。現在 401 時共用一次 refresh 再重試原請求。
 * refresh 走同網域 route handler（app/api/auth/refresh），由它轉送
 * refresh_token 並把後端 Set-Cookie 寫回前端網域，不依賴 rewrite 轉 cookie。
 * 注意：後端 refresh 每次重簽 7 天 refresh token（滑動式 session），
 * 活躍使用者不會被強制登出；絕對上限是產品決策，目前不設。
 */
let refreshPromise: Promise<SessionRefreshResult> | null = null;
let lastRefreshSuccessAt = 0;
let lastRefreshRetryAfterMs: number | undefined; // SU

function isRefreshEligible(url: string): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (url.includes("/api/auth/refresh") || url.includes("/api/auth/logout")) {
    return false;
  }
  try {
    if (window.localStorage.getItem("logout_pending") === "true") {
      return false;
    }
  } catch {
    // localStorage 不可用時照常嘗試 refresh
  }
  return true;
}

// 第 6 輪審查 HP：refresh 結果分三態。暫時性失敗（5xx/429/網路）
// 不可當登出，否則 refresh token 有效的使用者會被踢回首頁
export type SessionRefreshResult = "ok" | "unauthorized" | "transient" | "rateLimited";

export function ensureSession(): Promise<SessionRefreshResult> {
  if (typeof window === "undefined") {
    return Promise.resolve("unauthorized");
  }
  // 剛 refresh 成功過（10 秒內）的併發 401 不必再打一次
  if (Date.now() - lastRefreshSuccessAt < 10_000) {
    return Promise.resolve("ok");
  }
  if (!refreshPromise) {
    // AAP（AAJ 殘餘）：清除不可放 IIFE 內 finally——fetch 或
    // AbortSignal.timeout 同步拋錯時 IIFE 在賦值前就同步跑完，
    // 內層清除清的是仍為 null 的 refreshPromise，賦值再把已 settle
    // 的 transient 寫回卡死、永不重試。改外層 .finally 清除：回呼
    // 必為 microtask，同步完成也在賦值後才清，且清除先於呼叫端
    // 續行，下一次呼叫一定能重試；同一同步區塊的併發呼叫仍共用。
    // 身分守衛只在 __resetSessionRefreshForTesting 後有用（正式環境
    // 恆真）：舊一輪 settle 不清掉新一輪的共用 promise；但舊一輪
    // 仍可能寫入 lastRefreshSuccessAt/lastRefreshRetryAfterMs，
    // 守衛只隔離 promise 本身。
    const promise: Promise<SessionRefreshResult> = (async () => {
      lastRefreshRetryAfterMs = undefined; // SW
      try {
        const response = await fetch("/api/auth/refresh", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(10_000), // SZ
        });
        if (response.ok) {
          // WJ（TYP-4）：HTML 200（CF challenge/代理誤路由）不是 refresh
          // 成功；當成功會重試原請求再 401、把有效 session 當登出。
          // headers 缺失只會是測試 mock，維持原行為。
          const contentType = response.headers?.get("content-type");
          if (contentType && !isJsonContentType(contentType)) {
            return "transient" as const;
          }
          lastRefreshSuccessAt = Date.now();
          return "ok" as const;
        }
        if (response.status === 401 || response.status === 403) return "unauthorized" as const;
        lastRefreshRetryAfterMs = parseRetryAfterMs(response.headers?.get("retry-after"));
        // ST：429 保留，首頁仍顯示登入鈕
        return response.status === 429 ? ("rateLimited" as const) : ("transient" as const);
      } catch {
        return "transient" as const;
      }
    })().finally(() => {
      // 清掉共用 promise，下一次過期（約 1 小時後）能再 refresh。
      if (refreshPromise === promise) {
        refreshPromise = null;
      }
    });
    refreshPromise = promise;
  }
  return refreshPromise;
}

/** 測試用：重置共用 refresh promise。 */
export function __resetSessionRefreshForTesting(): void {
  refreshPromise = null;
  lastRefreshSuccessAt = 0;
  lastRefreshRetryAfterMs = undefined;
}

/**
 * ABR（ABM 殘餘）：fetchWithRefresh 預設逾時。後端收益 PDF 資料
 * 查詢上限 25 秒再串流產生，60 秒涵蓋產生+傳輸（比照收益同步
 * 70 秒量級）；無逾時時請求卡住會讓下載按鈕永遠停用（ABM 防連點
 * 後更明顯）。ABV 後三處正式呼叫端都自帶 signal（bootstrap 15 秒、
 * 收益匯出 60 秒、viewer zip 下載 180 秒分級），預設保留作防呆，
 * 不因下載分級放寬，避免一般 API 卡住更久。
 */
export const FETCH_WITH_REFRESH_TIMEOUT_MS = 60_000;

/**
 * 直接用 fetch 的呼叫端共用入口：401 時 refresh 一次再重試原請求一次。
 * body 必須可重送（字串 / FormData / undefined；目前呼叫端皆是 JSON 字串）。
 *
 * ABR：init 未帶 signal 時補預設逾時，同一 signal 貫穿首打、refresh
 * 後重打與呼叫端後續 res.blob() 讀取（總預算 60 秒；ensureSession
 * 自身 10 秒逾時不受此 signal 控制，refresh 期間到期會等它結束、
 * 重打立即 reject，實際上限約 70 秒）。呼叫端自帶 signal 者原樣
 * 使用、不另加逾時——自帶 signal 就要自負逾時（如 bootstrap 自帶
 * 15 秒；只傳取消用 signal 的新呼叫端會失去預設逾時，須自行合併）。
 */
export async function fetchWithRefresh(input: string, init: RequestInit = {}): Promise<Response> {
  const requestInit: RequestInit = init.signal
    ? init
    : { ...init, signal: AbortSignal.timeout(FETCH_WITH_REFRESH_TIMEOUT_MS) };
  const response = await fetch(input, requestInit);
  if (response.status !== 401 || !isRefreshEligible(input)) {
    return response;
  }
  const refreshed = await ensureSession();
  if (refreshed === "unauthorized") {
    return response;
  }
  if (refreshed === "transient" || refreshed === "rateLimited") {
    // VV（ERR-4）：合成 body 帶 code，直接讀 body 的呼叫端也能對應翻譯。
    // XW：client 不能用 server 的 errorResponse helper，以 satisfies
    // OpenAPI Error schema 鎖 { error, code } 形狀（code 不可 undefined）。
    return new Response(
      JSON.stringify({
        error: "Session refresh temporarily unavailable",
        code: refreshed === "rateLimited" ? "RATE_LIMITED" : "SESSION_REFRESH_UNAVAILABLE",
      } satisfies components["schemas"]["Error"]),
      {
        status: refreshed === "rateLimited" ? 429 : 503,
        headers: {
          "Content-Type": "application/json",
          ...(lastRefreshRetryAfterMs
            ? { "Retry-After": String(Math.ceil(lastRefreshRetryAfterMs / 1000)) }
            : {}),
        },
      }
    );
  }
  return fetch(input, requestInit);
}

// AAJ（ZV 殘餘）：httpClient complexity 51 拆分。以下子函式皆為原
// httpClient 逐字搬移、行為不變；attempt 留在 httpClient 閉包內共用
// lastAttemptTimedOut，不搬模組函式配 mutable state。ensureSession /
// fetchWithRefresh complexity 本就 <=10，不拆（避免動 refresh 狀態語意）。

interface AttemptResult {
  response: Response;
  data: unknown;
  /** body 不是合法 JSON（宣稱 JSON 但解析失敗，或成功回應非 JSON）。 */
  invalidBody: boolean;
  contentType: string | null;
}

interface BuiltRequest<T> {
  url: string;
  config: RequestInit;
  callerSignal: AbortSignal | undefined;
  timeout: number;
  skipAuth: boolean;
  silentStatuses: number[];
  validate: RequestOptions<T>["validate"];
}

function buildRequest<T>(endpoint: string, options?: RequestOptions<T>): BuiltRequest<T> {
  const requestOptions = {
    ...options,
    timeout: options?.timeout ?? 15000,
    skipAuth: options?.skipAuth ?? false,
    silentStatuses: options?.silentStatuses ?? [],
  };
  // validate 不可進 fetchOptions，否則會被當 RequestInit 欄位傳給 fetch
  const { timeout, skipAuth, silentStatuses, validate, ...fetchOptions } = requestOptions;

  // 確保 endpoint 以 / 開頭（如果不是完整的 URL）
  const url = endpoint.startsWith("http")
    ? endpoint
    : `${API_BASE_URL}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;

  // 設置請求標頭
  const headers = new Headers(requestOptions.headers);

  // 除非明確指定不需要 JSON content-type，否則預設添加
  if (!headers.has("Content-Type") && !(requestOptions.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }

  // 自動添加認證標頭
  if (!skipAuth) {
    // 主要使用 HttpOnly Cookies，所以不需要手動添加 Authorization header
    // Authorization 標頭將由瀏覽器自動處理 (cookie)
  }

  // 設置 fetch 選項
  const config: RequestInit = {
    ...fetchOptions,
    headers,
    // 預設包含憑證 (cookies)
    credentials: requestOptions.credentials || "include",
  };

  // 呼叫端 signal（React Query 取消/卸載）必須與內部 timeout 合併，
  // 以前直接覆蓋成 timeout controller，呼叫端 abort 完全沒作用。
  const callerSignal = fetchOptions.signal ?? undefined;

  return { url, config, callerSignal, timeout, skipAuth, silentStatuses, validate };
}

async function parseResponseBody(response: Response): Promise<AttemptResult> {
  const contentType = response.headers?.get("content-type") ?? null;
  // WJ（TYP-4）：解析失敗不在這裡丟。401 帶壞 body 仍要先 refresh、
  // !ok 帶壞 body 仍要照 status 丟 HttpClientError；成功回應的
  // 非 JSON/壞 JSON 在 refresh 與 !ok 處理之後才判 INVALID_RESPONSE。
  let data: unknown;
  let invalidBody = false;
  if (response.status === 204 || response.status === 205) {
    // 無 body，不讀（宣稱 JSON 的 204 讀 json 只會 SyntaxError）
    data = undefined;
  } else if (
    isJsonContentType(contentType) ||
    // 真實 Response 必有 headers；缺 headers 只會是測試 mock，讀 json
    (!response.headers && typeof response.json === "function")
  ) {
    try {
      data = await response.json();
    } catch (error) {
      // 只吞 JSON 解析失敗；AbortError/斷線 TypeError 必須原樣拋出。
      // Safari 可能丟 DOMException，用 name 判斷不用 instanceof。
      if (error instanceof Error && error.name === "SyntaxError") {
        invalidBody = true;
      } else {
        throw error;
      }
    }
  } else {
    data = await response.text();
    // 成功回應非 JSON（HTML 冒充 T）或 204/205 以外空 body 都無效；
    // 錯誤回應的 text 保留給 resolveErrorMessage fallback。
    if (response.ok && response.status !== 204 && response.status !== 205) {
      invalidBody = true;
    }
  }
  return { response, data, invalidBody, contentType };
}

async function refreshAfter401(
  result: AttemptResult,
  url: string,
  skipAuth: boolean,
  attempt: () => Promise<AttemptResult>
): Promise<AttemptResult> {
  if (result.response.status !== 401 || skipAuth || !isRefreshEligible(url)) {
    return result;
  }
  const refreshed = await ensureSession();
  if (refreshed === "ok") {
    return attempt();
  }
  if (refreshed === "transient" || refreshed === "rateLimited") {
    throw new HttpClientError(
      refreshed === "rateLimited"
        ? resolveErrorMessage(null, 429)
        : "Session refresh temporarily unavailable",
      refreshed === "rateLimited" ? 429 : 503,
      lastRefreshRetryAfterMs,
      // VV（ERR-4）：合成錯誤也要帶 code，UI 才能對應翻譯而非 generic
      { code: refreshed === "rateLimited" ? "RATE_LIMITED" : "SESSION_REFRESH_UNAVAILABLE" }
    );
  }
  return result;
}

function throwIfErrorResponse({ response, data }: AttemptResult, url: string): void {
  if (response.ok) {
    return;
  }
  // 處理 401 未授權錯誤
  if (response.status === 401) {
    apiLogger.warn("Unauthorized access request to:", url);
  }

  const errorMessage = resolveErrorMessage(data, response.status);
  const errorBody =
    data && typeof data === "object" ? (data as { code?: unknown; details?: unknown }) : undefined;

  throw new HttpClientError(
    errorMessage,
    response.status,
    parseRetryAfterMs(response.headers?.get("retry-after") ?? null),
    {
      code: typeof errorBody?.code === "string" ? errorBody.code : undefined,
      details: errorBody?.details,
      statusText: response.statusText || undefined,
    }
  );
}

function finalizeResult<T>(
  { response, data, invalidBody, contentType }: AttemptResult,
  validate: RequestOptions<T>["validate"]
): T {
  // WJ（TYP-4）：成功回應非 JSON/壞 JSON 合成 502（上游回應無效）。
  // 以前 HTML 字串冒充 T，getMe 的 `"user" in response` 對字串丟
  // TypeError、AuthContext 當暫時性不登出；用實際 200 會被判確定性
  // 錯誤而登出，違反 RV/RY。details 只放原始 status/content-type，
  // 不放 body 內容（可能是整頁 HTML）。
  if (invalidBody) {
    throw new HttpClientError("Invalid response from server", 502, undefined, {
      code: "INVALID_RESPONSE",
      details: { status: response.status, contentType },
      statusText: response.statusText || undefined,
    });
  }

  // 204/205 無 body 回 undefined；有 validate 時仍要過守衛，
  // 不能用 undefined 冒充 T。
  const result = response.status === 204 || response.status === 205 ? undefined : data;
  if (validate && !validate(result)) {
    throw new HttpClientError("Invalid response from server", response.status, undefined, {
      code: "INVALID_RESPONSE",
      details: { status: response.status, contentType },
      statusText: response.statusText || undefined,
    });
  }

  return result as T;
}

function toThrownError(
  error: unknown,
  callerSignal: AbortSignal | undefined,
  lastAttemptTimedOut: boolean,
  silentStatuses: number[]
): unknown {
  // 呼叫端主動取消（非 timeout）：原樣拋出 AbortError，讓 React Query
  // 認得是取消而不是請求失敗；只有內部 timeout 才換逾時訊息。
  if (callerSignal?.aborted && !lastAttemptTimedOut) {
    return error;
  }
  // 處理超時錯誤
  if (error instanceof Error && error.name === "AbortError") {
    return new RequestTimeoutError();
  }

  const shouldSilence =
    (error instanceof HttpClientError ||
      (error instanceof Error && error.name === "HttpClientError")) &&
    silentStatuses.includes((error as HttpClientError).status);

  if (!shouldSilence) {
    apiLogger.error("API Request Error:", error);
  }

  return error;
}

/**
 * 發送 API 請求
 */
export async function httpClient<T = unknown>(
  endpoint: string,
  options?: RequestOptions<T>
): Promise<T> {
  const { url, config, callerSignal, timeout, skipAuth, silentStatuses, validate } = buildRequest(
    endpoint,
    options
  );
  let lastAttemptTimedOut = false;

  // 每次嘗試各自建 AbortController/timeout，重試不沿用已 abort 的 signal
  // QH：讀 body 也在逾時範圍內，上游傳完 header 後 body 卡住不會無限掛著
  const attempt = async (): Promise<AttemptResult> => {
    const controller = new AbortController();
    lastAttemptTimedOut = false;
    const timeoutId = setTimeout(() => {
      lastAttemptTimedOut = true;
      controller.abort();
    }, timeout);
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    try {
      const response = await fetch(url, { ...config, signal: controller.signal });
      return await parseResponseBody(response);
    } finally {
      clearTimeout(timeoutId);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  };

  try {
    apiLogger.info(`${config.method || "GET"} ${url}`);
    const result = await refreshAfter401(await attempt(), url, skipAuth, attempt);
    throwIfErrorResponse(result, url);
    return finalizeResult(result, validate);
  } catch (error) {
    throw toThrownError(error, callerSignal, lastAttemptTimedOut, silentStatuses);
  }
}
