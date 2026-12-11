import { NextResponse } from "next/server";
import { resolveBackendOrigin } from "@/lib/server/backend-url";

const DASHBOARD_CACHE_CONTROL = "private, max-age=30, stale-while-revalidate=30";
const NO_STORE_CACHE_CONTROL = "private, no-store, max-age=0";

type UpstreamError = Error & { status?: number; retryAfter?: string | null };

export async function GET(request: Request) {
  const backendOrigin = resolveBackendOrigin();
  if (!backendOrigin) {
    console.error("[Streamer Dashboard] Backend URL is not configured");
    return NextResponse.json(
      { error: "Backend URL is not configured" },
      {
        status: 502,
        headers: { "Cache-Control": NO_STORE_CACHE_CONTROL },
      }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const range = searchParams.get("range") || "30d";
    const granularity = searchParams.get("granularity") || "day";
    const subsRange = searchParams.get("subsRange") || range;

    const cookie = request.headers.get("cookie") || "";
    const headers = { cookie };

    const fetchJson = async (path: string) => {
      const response = await fetch(`${backendOrigin}${path}`, {
        headers,
        // 第 6 輪審查 BZ：請求帶使用者 cookie，不可寫入 Next Data Cache（跨使用者共用）；
        // 瀏覽器端快取仍由回應的 private Cache-Control 控制。
        cache: "no-store",
      });

      if (!response.ok) {
        // 第 4 輪審查 AE + 第 5 輪 AI-2：保留上游 status（401 讓前端
        // fetchWithRefresh 觸發 session refresh；429/403 不要偽裝成 500）；
        // 不要把後端錯誤原文轉送給瀏覽器。
        const error = new Error(`Request failed: ${response.status}`) as UpstreamError;
        error.status = response.status;
        error.retryAfter = response.headers.get("retry-after");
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
            failures.find(
              (failure) => (failure.reason as UpstreamError | null)?.status === status
            )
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
          "Cache-Control": DASHBOARD_CACHE_CONTROL,
        },
      }
    );
  } catch (error) {
    const upstream = error as UpstreamError | null;
    const upstreamStatus = upstream?.status;
    const passthroughStatus =
      upstreamStatus === 401 || upstreamStatus === 429 || upstreamStatus === 403
        ? upstreamStatus
        : 500;
    const headers: Record<string, string> = {
      "Cache-Control": NO_STORE_CACHE_CONTROL,
    };
    if (passthroughStatus === 429 && upstream?.retryAfter) {
      headers["Retry-After"] = upstream.retryAfter;
    }
    // 第 6 輪審查 BX：上游失敗留 server log；只記 status/message，不記 cookie/body
    console.error("[Streamer Dashboard] Upstream request failed", {
      status: upstreamStatus ?? null,
      message: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      {
        error:
          passthroughStatus === 401
            ? "Unauthorized"
            : passthroughStatus === 429
              ? "Too many requests"
              : passthroughStatus === 403
                ? "Forbidden"
                : "Dashboard bootstrap failed",
      },
      {
        status: passthroughStatus,
        headers,
      }
    );
  }
}
