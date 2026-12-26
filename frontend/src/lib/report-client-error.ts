import { omitUndefined } from "./omit-undefined";
import { getApiUrl } from "./api/getApiUrl";
import { isChunkLoadError } from "./chunk-load-error";

/**
 * 把 render 錯誤回報到第一方後端端點
 * （POST /api/client-error，寫入後端 logger；不引入外部追蹤服務）。
 *
 * - 只在 production 送出，development 維持 console 診斷。
 * - 同一錯誤 session 內去重、單 session 上限 5 次，避免錯誤迴圈
 *   灌爆端點（後端另有每 key 20 次/分、全站 60 次/分限流）。
 * - 只送 pathname 不送 query（query 可能帶 code/token）。
 * - 絕不丟錯：回報失敗不能讓 error boundary 自己再出錯。
 *
 * 訊息含變動內容（數值、UUID、時間戳）時，
 * 輪詢頁 boundary 每輪 reset 再 throw 的 key 每輪不同，約 5 輪
 * 吃光 session 上限、擠掉後續真錯誤。去重 key 改用正規化訊息
 * （payload 送原文），並加每區段配額 2 筆兜底未預見的變動
 * 型態；整頁錯誤（無 section）不套區段配額。殘餘：多區段同時
 * 出現未預見變動型態仍可能吃滿 5 筆。
 */

const MAX_REPORTS_PER_SESSION = 5;
const MAX_REPORTS_PER_SECTION = 2;

const reportedKeys = new Set<string>();
const sectionReportCounts = new Map<string, number>();
let reportCount = 0;

/** 測試用：重置去重與計數狀態 */
export function resetClientErrorReportsForTests(): void {
  reportedKeys.clear();
  sectionReportCounts.clear();
  reportCount = 0;
}

/**
 * 去重用正規化。只併「獨立」數字（\b 界定），屬性名內嵌
 * 數字（tier1Count vs tier2Count）不併；引號內字串不動（屬性名
 * 是分辨根因的資訊）。Minified React error 整句跳過：錯誤碼 31 與
 * 185 是不同根因，且 args[] 是唯一分辨資訊，變動重複由區段
 * 配額兜底。
 */
function normalizeMessageForDedupe(message: string): string {
  if (message.startsWith("Minified React error #")) {
    return message;
  }
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "#");
}

interface ParsedClientError {
  rawMessage: string;
  errorName: string;
  digest?: string;
  stack?: string;
}

/**
 * boundary 支援非 Error throw（throw "x" / null / 物件），
 * 入口先正規化輸入再組 payload、扣額度；舊版有 section 時送
 * "[section:x] undefined" 且所有字串 throw 共用 key，無 section
 * 時扣了額度才在 message.slice 爆掉、根本沒送。String(error)
 * 本身可能 throw（toString 壞掉），呼叫端尚未扣額度時呼叫。
 * digest/stack 非 string 不送（後端會 400 整筆遺失）。
 */
function parseClientError(error: unknown): ParsedClientError {
  const record =
    error !== null && typeof error === "object" ? (error as Record<string, unknown>) : null;
  return omitUndefined<ParsedClientError>({
    rawMessage: record && typeof record.message === "string" ? record.message : String(error),
    errorName: record && typeof record.name === "string" ? record.name : "Error",
    digest: record && typeof record.digest === "string" ? record.digest : undefined,
    stack: record && typeof record.stack === "string" ? record.stack : undefined,
  });
}

export function reportClientError(
  error: unknown,
  boundary: "locale" | "global",
  section?: string
): void {
  try {
    if (process.env.NODE_ENV !== "production") {
      return;
    }
    const { rawMessage, errorName, digest, stack } = parseClientError(error);

    // 局部 boundary（SectionErrorBoundary）傳 section 標記，
    // 以 [section:x] 前綴併入 message 辨識失敗區段（不擴後端
    // boundary enum，舊後端收到新 enum 會 400 遺失回報）。
    // chunk 類錯誤跨區段合併去重：共用 chunk 失敗時同頁多個區段
    // 同時報，逐筆送會吃光單 session 5 筆上限、擠掉後續真錯誤，
    // 部署後大量舊分頁也會搶後端全站限流額度；只送第一筆。
    const isChunkLoad = isChunkLoadError(error);
    // production 的 server 錯誤 message 多為同一句通用文字，
    // 去重鍵優先用 digest，否則不同錯誤會被併掉。ACK：key 含
    // section（不同區段同一句錯誤如 value.slice 要各報一筆
    // 才知道哪幾區段壞），digest 與 chunk 維持全域合併。
    const dedupeKey = isChunkLoad
      ? "chunk-load"
      : (digest ?? `${section ?? ""}|${errorName}:${normalizeMessageForDedupe(rawMessage)}`);
    if (reportedKeys.has(dedupeKey)) {
      return;
    }
    // 每區段配額。chunk 那筆不計（部署問題不吃區段真錯誤
    // 預算），但計入 session 上限；無 section 的整頁錯誤不套。
    const sectionCount = section ? (sectionReportCounts.get(section) ?? 0) : 0;
    if (!isChunkLoad && section && sectionCount >= MAX_REPORTS_PER_SECTION) {
      return;
    }
    if (reportCount >= MAX_REPORTS_PER_SESSION) {
      return;
    }

    const payload = {
      boundary,
      message: (section ? `[section:${section}] ${rawMessage}` : rawMessage).slice(0, 500),
      stack: stack?.slice(0, 2000),
      digest,
      path: typeof window !== "undefined" ? window.location.pathname : undefined,
      locale:
        typeof document !== "undefined" ? document.documentElement.lang || undefined : undefined,
    };
    // payload 與 URL 先組好才扣額度，組裝失敗不佔配額。
    const url = getApiUrl("/api/client-error");
    const body = JSON.stringify(payload);

    reportedKeys.add(dedupeKey);
    reportCount += 1;
    if (!isChunkLoad && section) {
      sectionReportCounts.set(section, sectionCount + 1);
    }

    // render 錯誤時頁面還在，fetch keepalive 即可，不需 sendBeacon。
    // jest.setup 的 fetch mock 可能回 undefined，Promise.resolve 包住再 catch。
    void Promise.resolve(
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
        credentials: "include",
      })
    ).catch(() => undefined);
  } catch {
    // 回報本身失敗就放棄，不影響 error boundary 顯示
  }
}
