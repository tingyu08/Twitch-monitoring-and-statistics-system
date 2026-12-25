import { NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";
import { NO_STORE_CACHE_CONTROL } from "@/lib/server/cache-control";
import {
  errorResponse,
  parseUpstreamErrorCode,
  type ApiErrorBody,
  type KnownErrorCode,
  type UpstreamErrorCode,
} from "@/lib/server/error-response";

// 第 6 輪審查 DB：上游 fetch 沒有逾時，後端卡住時整頁圖表一直轉圈；逾時回 504
const UPSTREAM_TIMEOUT_MS = 10_000;

type UpstreamError = Error & {
  status?: number;
  retryAfter?: string | null;
  code?: UpstreamErrorCode;
};

// XI（ERR-3）：上游 code 只在原樣透傳 status（401/403/429）時轉送，
// 且須經 parseUpstreamErrorCode 驗證 SCREAMING_SNAKE 形狀（XW）；
// 映射成 500 的上游錯誤一律 INTERNAL_ERROR，不讓 status 與 code
// 自相矛盾，也不轉送上游 error 原文。
const PASSTHROUGH_STATUSES = [401, 429, 403];

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

// 第 6 輪審查 ABG：catch 錯誤映射抽出，GET complexity 25 降回基準內，行為逐字不變
function upstreamErrorResponse(error: unknown): NextResponse<ApiErrorBody> {
  const upstream = error as UpstreamError | null;
  const upstreamStatus = upstream?.status;
  const timedOut = isTimeoutError(error);
  const passthroughStatus: 401 | 403 | 429 | 500 | 504 = timedOut
    ? 504
    : upstreamStatus === 401 || upstreamStatus === 429 || upstreamStatus === 403
      ? upstreamStatus
      : 500;
  // 第 6 輪審查 BX：上游失敗留 server log；只記 status/message，不記 cookie/body
  console.error("[Streamer Dashboard] Upstream request failed", {
    status: upstreamStatus ?? (timedOut ? "timeout" : null),
    message: error instanceof Error ? error.message : String(error),
  });
  const ERROR_BY_STATUS: Record<typeof passthroughStatus, { error: string; code: KnownErrorCode }> =
    {
      401: { error: "Unauthorized", code: "UNAUTHORIZED" },
      429: { error: "Too many requests", code: "RATE_LIMITED" },
      403: { error: "Forbidden", code: "FORBIDDEN" },
      504: { error: "Upstream timeout", code: "GATEWAY_TIMEOUT" },
      500: { error: "Dashboard bootstrap failed", code: "INTERNAL_ERROR" },
    };
  const mapped = ERROR_BY_STATUS[passthroughStatus];
  // 透傳 status 才用上游 code（如 AUTH_TOKEN_INVALIDATED 區分失效原因）
  const code = PASSTHROUGH_STATUSES.includes(passthroughStatus)
    ? (upstream?.code ?? mapped.code)
    : mapped.code;
  return errorResponse(passthroughStatus, code, mapped.error, {
    // Retry-After 只在 429 轉送（403 即使上游有帶也不轉）
    retryAfter: passthroughStatus === 429 ? upstream?.retryAfter : null,
  });
}

export async function GET(request: Request) {
  const backendOrigin = resolveBackendOrigin();
  if (!backendOrigin) {
    console.error("[Streamer Dashboard] Backend URL is not configured");
    return errorResponse(502, "BAD_GATEWAY", "Backend URL is not configured");
  }

  try {
    const { searchParams } = new URL(request.url);
    const range = searchParams.get("range") || "30d";
    const granularity = searchParams.get("granularity") || "day";
    const subsRange = searchParams.get("subsRange") || range;

    // 第 6 輪審查 EY：參數原樣插進上游 URL，searchParams.get 會先解碼，
    // ?range=30d%26granularity%3Dweek 可注入額外上游參數；非法值也會被
    // 上游 400 後在此映射成 500。比照後端白名單先擋下回 400，不打上游。
    const validRanges = ["7d", "30d", "90d"];
    if (
      !validRanges.includes(range) ||
      !validRanges.includes(subsRange) ||
      !["day", "week"].includes(granularity)
    ) {
      return errorResponse(400, "BAD_REQUEST", "Invalid range or granularity parameter");
    }

    const cookie = request.headers.get("cookie") || "";
    const headers = { cookie };

    const fetchJson = async (path: string) => {
      const response = await fetch(`${backendOrigin}${path}`, {
        headers,
        // 第 6 輪審查 BZ：請求帶使用者 cookie，不可寫入 Next Data Cache（跨使用者共用）。
        cache: "no-store",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        // 第 4 輪審查 AE + 第 5 輪 AI-2：保留上游 status（401 讓前端
        // fetchWithRefresh 觸發 session refresh；429/403 不要偽裝成 500）；
        // 不要把後端錯誤原文轉送給瀏覽器。
        const error = new Error(`Request failed: ${response.status}`) as UpstreamError;
        error.status = response.status;
        error.retryAfter = response.headers.get("retry-after");
        if (PASSTHROUGH_STATUSES.includes(response.status)) {
          // 只取 code 欄位；解析失敗（HTML/壞 JSON/逾時）不改變 status，
          // 401 仍須觸發前端 refresh，不能因讀 body 失敗變 500/504。
          const upstreamBody: unknown = await response.json().catch(() => null);
          const upstreamCode = parseUpstreamErrorCode(upstreamBody);
          if (upstreamCode) {
            error.code = upstreamCode;
          }
        }
        throw error;
      }

      return response.json();
    };

    const results = await Promise.allSettled([
      fetchJson(`/api/streamer/me/summary?range=${range}`),
      fetchJson(`/api/streamer/me/time-series?range=${range}&granularity=${granularity}`),
      fetchJson(`/api/streamer/me/heatmap?range=${range}`),
      fetchJson(`/api/streamer/me/subscription-trend?range=${subsRange}`),
    ]);

    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    if (failures.length > 0) {
      // 多個上游錯誤同時發生時，401 優先（前端要先 refresh），其次 429、403。
      const priority = [401, 429, 403];
      const chosen =
        priority
          .map((status) =>
            failures.find((failure) => (failure.reason as UpstreamError | null)?.status === status)
          )
          .find(Boolean) ?? failures[0];
      throw chosen.reason;
    }

    const [summary, timeSeries, heatmap, subscriptionTrend] = results.map(
      (result) => (result as PromiseFulfilledResult<unknown>).value
    );

    return NextResponse.json(
      {
        summary,
        timeSeries,
        heatmap,
        subscriptionTrend,
      },
      {
        headers: {
          // 第 6 輪審查 DA：私人統計不可進瀏覽器快取（URL 相同、不看 cookie，
          // 同一台電腦換帳號會讀到上一位實況主的資料），比照 viewer 端第 4 輪 W。
          "Cache-Control": NO_STORE_CACHE_CONTROL,
        },
      }
    );
  } catch (error) {
    return upstreamErrorResponse(error);
  }
}
