import { NextResponse } from "next/server";

const API_BASE_URL =
  process.env.NEXT_PUBLIC_BACKEND_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  (process.env.NODE_ENV === "production" ? "" : "http://localhost:4000");

const DASHBOARD_REVALIDATE_SECONDS = 30;
const DASHBOARD_CACHE_CONTROL = "private, max-age=30, stale-while-revalidate=30";
const NO_STORE_CACHE_CONTROL = "private, no-store, max-age=0";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const range = searchParams.get("range") || "30d";
    const granularity = searchParams.get("granularity") || "day";
    const subsRange = searchParams.get("subsRange") || range;

    const cookie = request.headers.get("cookie") || "";
    const headers = { cookie };

    const fetchJson = async (path: string) => {
      const response = await fetch(`${API_BASE_URL}${path}`, {
        headers,
        next: { revalidate: DASHBOARD_REVALIDATE_SECONDS },
      });

      if (!response.ok) {
        // 第 4 輪審查 AE：保留上游 status（尤其 401，前端 fetchWithRefresh
        // 靠它觸發 session refresh）；不要把後端錯誤原文轉送給瀏覽器。
        const error = new Error(`Request failed: ${response.status}`) as Error & {
          status?: number;
        };
        error.status = response.status;
        throw error;
      }

      return response.json();
    };

    const [summary, timeSeries, heatmap, subscriptionTrend] = await Promise.all([
      fetchJson(`/api/streamer/me/summary?range=${range}`),
      fetchJson(`/api/streamer/me/time-series?range=${range}&granularity=${granularity}`),
      fetchJson(`/api/streamer/me/heatmap?range=${range}`),
      fetchJson(`/api/streamer/me/subscription-trend?range=${subsRange}`),
    ]);

    return NextResponse.json({
      summary,
      timeSeries,
      heatmap,
      subscriptionTrend,
    }, {
      headers: {
        "Cache-Control": DASHBOARD_CACHE_CONTROL,
      },
    });
  } catch (error) {
    const upstreamStatus = (error as { status?: number } | null)?.status;
    return NextResponse.json(
      {
        error:
          upstreamStatus === 401
            ? "Unauthorized"
            : "Dashboard bootstrap failed",
      },
      {
        status: upstreamStatus === 401 ? 401 : 500,
        headers: {
          "Cache-Control": NO_STORE_CACHE_CONTROL,
        },
      }
    );
  }
}
