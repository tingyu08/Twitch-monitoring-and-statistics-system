// 第 6 輪審查 BX：上游失敗要留 server log，但不能記 cookie/body。
jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn(
      (body: unknown, init?: { status?: number; headers?: Record<string, string> }) => ({
        body,
        status: init?.status ?? 200,
        headers: init?.headers,
      })
    ),
  },
}));

jest.mock("@/lib/server/backend-url", () => ({
  resolveBackendOrigin: jest.fn(() => "https://backend.example"),
}));

import { GET } from "../route";
import { resolveBackendOrigin } from "@/lib/server/backend-url";

const SECRET_COOKIE = "auth_token=secret-access-token";
const SECRET_BODY = "internal stack trace with secret";

function makeRequest() {
  // jsdom 沒有 Request，handler 只用到 url 與 headers.get
  return {
    url: "https://frontend.example/api/streamer/dashboard?range=30d",
    headers: { get: (name: string) => (name === "cookie" ? SECRET_COOKIE : null) },
  } as unknown as Request;
}

describe("GET /api/streamer/dashboard proxy logging", () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("logs upstream status/message without cookie or body", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      headers: { get: () => null },
      text: async () => SECRET_BODY,
      json: async () => ({ error: SECRET_BODY }),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as { status: number };

    expect(response.status).toBe(500);
    // ABL：四支全失敗，未選中的三支併入同一筆 log
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: 500,
      message: "Request failed: 500",
      additionalFailures: [
        { upstream: "time-series", status: 500, message: "Request failed: 500" },
        { upstream: "heatmap", status: 500, message: "Request failed: 500" },
        { upstream: "subscription-trend", status: 500, message: "Request failed: 500" },
      ],
    });
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain("secret-access-token");
    expect(logged).not.toContain(SECRET_BODY);
  });

  it("logs network errors with null status", async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error("fetch failed")) as never;

    const response = (await GET(makeRequest())) as unknown as { status: number };

    expect(response.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: null,
      message: "fetch failed",
      additionalFailures: [
        { upstream: "time-series", status: null, message: "fetch failed" },
        { upstream: "heatmap", status: null, message: "fetch failed" },
        { upstream: "subscription-trend", status: null, message: "fetch failed" },
      ],
    });
  });

  it("does not log on success", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({}),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as { status: number };

    expect(response.status).toBe(200);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // 第 6 輪審查 BZ：帶 cookie 的上游請求不可進 Next Data Cache
  // 第 6 輪審查 DA：成功回應也不可進瀏覽器快取（同機換帳號會看到上一位資料）
  it("fetches upstream with no-store and responds with no-store", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({}),
    });
    global.fetch = fetchMock as never;

    const response = (await GET(makeRequest())) as unknown as {
      headers: Record<string, string>;
    };

    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({ cache: "no-store", headers: { cookie: SECRET_COOKIE } });
      expect(init).not.toHaveProperty("next");
    }
    expect(response.headers["Cache-Control"]).toBe("private, no-store, max-age=0");
  });

  // 第 6 輪審查 DB：上游 fetch 要帶逾時 signal，逾時回 504 並留 log
  it("passes a timeout signal upstream and maps timeouts to 504", async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, "timeout");
    const fetchMock = jest.fn((_url: string, _init: { signal?: AbortSignal }) =>
      Promise.reject(
        Object.assign(new Error("The operation was aborted due to timeout"), {
          name: "TimeoutError",
        })
      )
    );
    global.fetch = fetchMock as never;

    const response = (await GET(makeRequest())) as unknown as {
      status: number;
      body: { error: string };
    };

    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.signal).toBeDefined();
    }
    expect(response.status).toBe(504);
    expect(response.body).toEqual({ error: "Upstream timeout", code: "GATEWAY_TIMEOUT" });
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: "timeout",
      message: "The operation was aborted due to timeout",
      additionalFailures: [
        {
          upstream: "time-series",
          status: "timeout",
          message: "The operation was aborted due to timeout",
        },
        {
          upstream: "heatmap",
          status: "timeout",
          message: "The operation was aborted due to timeout",
        },
        {
          upstream: "subscription-trend",
          status: "timeout",
          message: "The operation was aborted due to timeout",
        },
      ],
    });
  });

  // 第 6 輪審查 EY：非法 range/granularity/subsRange（含參數注入字串）
  // 回 400 且不打上游，不再映射成 500
  it.each(["range=365d", "range=30d%26granularity%3Dweek", "granularity=month", "subsRange=1d"])(
    "returns 400 without calling upstream for ?%s",
    async (query) => {
      global.fetch = jest.fn() as never;
      const request = {
        url: `https://frontend.example/api/streamer/dashboard?${query}`,
        headers: { get: (name: string) => (name === "cookie" ? SECRET_COOKIE : null) },
      } as unknown as Request;

      const response = (await GET(request)) as unknown as { status: number; body: unknown };

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: "Invalid range or granularity parameter",
        code: "BAD_REQUEST",
      });
      expect(global.fetch).not.toHaveBeenCalled();
    }
  );

  // XI（ERR-3）：透傳 status（401/403/429）轉送上游 code，error 原文不轉送
  it("passes through upstream code on 401 without leaking upstream error text", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => ({ error: SECRET_BODY, code: "AUTH_TOKEN_INVALIDATED" }),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Unauthorized", code: "AUTH_TOKEN_INVALIDATED" });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRET_BODY);
  });

  it("falls back to generic code when upstream code is malformed or body unparsable", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      headers: { get: () => null },
      json: async () => ({ error: SECRET_BODY, code: "not a code!" }),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: "Forbidden", code: "FORBIDDEN" });
  });

  it("keeps 401 when upstream error body cannot be parsed", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => {
        throw new Error("invalid json");
      },
    }) as never;

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Unauthorized", code: "UNAUTHORIZED" });
  });

  // XI：映射成 500 的上游錯誤不透傳 code（status/code 不自相矛盾）
  it("maps upstream 503 to 500 INTERNAL_ERROR without passing its code", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      headers: { get: () => null },
      json: async () => ({ error: SECRET_BODY, code: "SERVICE_UNAVAILABLE" }),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: "Dashboard bootstrap failed",
      code: "INTERNAL_ERROR",
    });
  });

  it("returns 502 with BAD_GATEWAY when backend URL is not configured", async () => {
    (resolveBackendOrigin as jest.Mock).mockReturnValueOnce(null);
    global.fetch = jest.fn() as never;

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: "Backend URL is not configured",
      code: "BAD_GATEWAY",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // XW：AbortSignal.timeout 的 DOMException 自帶數字 code 23，
  // 504 不可把 upstream.code 透傳出去（PASSTHROUGH 守門鎖定）
  it("maps timeout DOMException code 23 to GATEWAY_TIMEOUT, not code 23", async () => {
    global.fetch = jest.fn().mockRejectedValue(
      Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
        code: 23,
      })
    ) as never;

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(504);
    expect(response.body).toEqual({ error: "Upstream timeout", code: "GATEWAY_TIMEOUT" });
  });

  // XW：Retry-After 只在 429 轉送，403 即使上游有帶也不轉
  it("forwards Retry-After on upstream 429", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: (name: string) => (name === "retry-after" ? "30" : null) },
      json: async () => ({ error: SECRET_BODY, code: "RATE_LIMITED" }),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as {
      status: number;
      body: unknown;
      headers: Record<string, string>;
    };

    expect(response.status).toBe(429);
    expect(response.body).toEqual({ error: "Too many requests", code: "RATE_LIMITED" });
    expect(response.headers["Retry-After"]).toBe("30");
    expect(response.headers["Cache-Control"]).toBe("private, no-store, max-age=0");
  });

  it("does not forward Retry-After on upstream 403", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      headers: { get: (name: string) => (name === "retry-after" ? "30" : null) },
      json: async () => ({ error: SECRET_BODY, code: "FORBIDDEN" }),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as {
      status: number;
      headers: Record<string, string>;
    };

    expect(response.status).toBe(403);
    expect(response.headers["Retry-After"]).toBeUndefined();
    expect(response.headers["Cache-Control"]).toBe("private, no-store, max-age=0");
  });
});

// 第 6 輪審查 ABG：拆分前特徵測試，鎖成功對位、參數預設、混合失敗優先序
describe("GET /api/streamer/dashboard characterization (ABG)", () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeRequestWithQuery(query: string, cookie: string | null = SECRET_COOKIE) {
    return {
      url: `https://frontend.example/api/streamer/dashboard${query}`,
      headers: { get: (name: string) => (name === "cookie" ? cookie : null) },
    } as unknown as Request;
  }

  type UpstreamOutcome =
    { status: number; body?: unknown; retryAfter?: string | null } | { reject: unknown };

  // 依 URL 路徑回值而非呼叫順序，路徑對調才測得出來
  function mockUpstream(outcomes: Record<string, UpstreamOutcome>) {
    const fetchMock = jest.fn((url: string, _init?: unknown) => {
      const key = Object.keys(outcomes).find((k) => url.includes(k));
      const outcome: UpstreamOutcome = key ? outcomes[key] : { status: 200, body: {} };
      if ("reject" in outcome) {
        return Promise.reject(outcome.reject);
      }
      return Promise.resolve({
        ok: outcome.status >= 200 && outcome.status < 300,
        status: outcome.status,
        headers: {
          get: (name: string) => (name === "retry-after" ? (outcome.retryAfter ?? null) : null),
        },
        json: async () => outcome.body ?? {},
      });
    });
    global.fetch = fetchMock as never;
    return fetchMock;
  }

  it("maps each upstream payload to its response key and calls exact default URLs", async () => {
    const fetchMock = mockUpstream({
      summary: { status: 200, body: { marker: "summary" } },
      "time-series": { status: 200, body: { marker: "timeSeries" } },
      heatmap: { status: 200, body: { marker: "heatmap" } },
      "subscription-trend": { status: 200, body: { marker: "subscriptionTrend" } },
    });

    const response = (await GET(makeRequestWithQuery(""))) as unknown as {
      status: number;
      body: unknown;
    };

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      summary: { marker: "summary" },
      timeSeries: { marker: "timeSeries" },
      heatmap: { marker: "heatmap" },
      subscriptionTrend: { marker: "subscriptionTrend" },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://backend.example/api/streamer/me/summary?range=30d",
      "https://backend.example/api/streamer/me/time-series?range=30d&granularity=day",
      "https://backend.example/api/streamer/me/heatmap?range=30d",
      "https://backend.example/api/streamer/me/subscription-trend?range=30d",
    ]);
  });

  it("passes explicit range/granularity/subsRange to upstream URLs", async () => {
    const fetchMock = mockUpstream({});

    await GET(makeRequestWithQuery("?range=7d&granularity=week&subsRange=90d"));

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://backend.example/api/streamer/me/summary?range=7d",
      "https://backend.example/api/streamer/me/time-series?range=7d&granularity=week",
      "https://backend.example/api/streamer/me/heatmap?range=7d",
      "https://backend.example/api/streamer/me/subscription-trend?range=90d",
    ]);
  });

  it("defaults subsRange to the given range, not 30d", async () => {
    const fetchMock = mockUpstream({});

    await GET(makeRequestWithQuery("?range=7d"));

    expect(fetchMock.mock.calls.map(([url]) => url)).toContain(
      "https://backend.example/api/streamer/me/subscription-trend?range=7d"
    );
  });

  it("treats empty-string params as defaults", async () => {
    const fetchMock = mockUpstream({});

    const response = (await GET(
      makeRequestWithQuery("?range=&granularity=&subsRange=")
    )) as unknown as { status: number };

    expect(response.status).toBe(200);
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain(
      "https://backend.example/api/streamer/me/time-series?range=30d&granularity=day"
    );
  });

  it("sends empty cookie header when request has none", async () => {
    const fetchMock = mockUpstream({});

    await GET(makeRequestWithQuery("", null));

    for (const [, init] of fetchMock.mock.calls) {
      expect((init as { headers: { cookie: string } }).headers.cookie).toBe("");
    }
  });

  it("prefers 401 over an earlier 429 and takes code/retryAfter from the 401", async () => {
    mockUpstream({
      summary: { status: 429, body: { code: "RATE_LIMIT_EXCEEDED" }, retryAfter: "30" },
      "time-series": { status: 401, body: { code: "AUTH_TOKEN_INVALIDATED" } },
    });

    const response = (await GET(makeRequest())) as unknown as {
      status: number;
      body: unknown;
      headers: Record<string, string>;
    };

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Unauthorized", code: "AUTH_TOKEN_INVALIDATED" });
    expect(response.headers["Retry-After"]).toBeUndefined();
  });

  it("prefers 429 over 403 and forwards the 429 code and Retry-After", async () => {
    mockUpstream({
      summary: { status: 403, body: { code: "ACCOUNT_SUSPENDED" } },
      heatmap: { status: 429, body: { code: "RATE_LIMIT_EXCEEDED" }, retryAfter: "45" },
    });

    const response = (await GET(makeRequest())) as unknown as {
      status: number;
      body: unknown;
      headers: Record<string, string>;
    };

    expect(response.status).toBe(429);
    expect(response.body).toEqual({ error: "Too many requests", code: "RATE_LIMIT_EXCEEDED" });
    expect(response.headers["Retry-After"]).toBe("45");
  });

  it("prefers 403 over 500 and passes through the distinct 403 code", async () => {
    mockUpstream({
      summary: { status: 500, body: { code: "INTERNAL_ERROR" } },
      heatmap: { status: 403, body: { code: "ACCOUNT_SUSPENDED" } },
    });

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: "Forbidden", code: "ACCOUNT_SUSPENDED" });
  });

  it("falls back to the first failure when none has priority status", async () => {
    mockUpstream({
      summary: { status: 503, body: { code: "SERVICE_UNAVAILABLE" } },
      heatmap: { status: 500, body: { code: "INTERNAL_ERROR" } },
    });

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: "Dashboard bootstrap failed",
      code: "INTERNAL_ERROR",
    });
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: 503,
      message: "Request failed: 503",
      additionalFailures: [{ upstream: "heatmap", status: 500, message: "Request failed: 500" }],
    });
  });

  it("prefers 401 over a timeout on another upstream", async () => {
    mockUpstream({
      summary: {
        reject: Object.assign(new Error("The operation was aborted due to timeout"), {
          name: "TimeoutError",
        }),
      },
      heatmap: { status: 401, body: { code: "AUTH_TOKEN_INVALIDATED" } },
    });

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Unauthorized", code: "AUTH_TOKEN_INVALIDATED" });
  });

  it("maps AbortError to 504 like TimeoutError", async () => {
    mockUpstream({
      summary: { reject: Object.assign(new Error("aborted"), { name: "AbortError" }) },
    });

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(504);
    expect(response.body).toEqual({ error: "Upstream timeout", code: "GATEWAY_TIMEOUT" });
  });

  it("maps a non-Error rejection to 500 with String(error) in the log", async () => {
    mockUpstream({ summary: { reject: null } });

    const response = (await GET(makeRequest())) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: "Dashboard bootstrap failed",
      code: "INTERNAL_ERROR",
    });
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: null,
      message: "null",
    });
  });

  it("passes through a distinct 429 code and omits Retry-After when upstream has none", async () => {
    mockUpstream({
      summary: { status: 429, body: { code: "RATE_LIMIT_EXCEEDED" }, retryAfter: null },
    });

    const response = (await GET(makeRequest())) as unknown as {
      status: number;
      body: unknown;
      headers: Record<string, string>;
    };

    expect(response.status).toBe(429);
    expect(response.body).toEqual({ error: "Too many requests", code: "RATE_LIMIT_EXCEEDED" });
    expect(response.headers["Retry-After"]).toBeUndefined();
  });

  it("returns 502 before validating params when backend URL is not configured", async () => {
    (resolveBackendOrigin as jest.Mock).mockReturnValueOnce(null);
    global.fetch = jest.fn() as never;

    const response = (await GET(makeRequestWithQuery("?range=365d"))) as unknown as {
      status: number;
      body: unknown;
    };

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: "Backend URL is not configured",
      code: "BAD_GATEWAY",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// 第 6 輪審查 ABL：多上游同時失敗時，未被選中的失敗也要留 log
describe("GET /api/streamer/dashboard ABL multi-failure logging", () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockByPath(outcomes: Record<string, { status: number } | { reject: unknown }>) {
    global.fetch = jest.fn((url: string) => {
      const key = Object.keys(outcomes).find((k) => url.includes(k));
      const outcome = key ? outcomes[key] : { status: 200 };
      if ("reject" in outcome) {
        return Promise.reject(outcome.reject);
      }
      return Promise.resolve({
        ok: outcome.status >= 200 && outcome.status < 300,
        status: outcome.status,
        headers: { get: () => null },
        json: async () => ({}),
      });
    }) as never;
  }

  it("logs unchosen failures alongside the chosen 401", async () => {
    mockByPath({
      summary: { status: 401 },
      heatmap: { status: 500 },
      "subscription-trend": {
        reject: Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      },
    });

    const response = (await GET(makeRequest())) as unknown as { status: number };

    expect(response.status).toBe(401);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: 401,
      message: "Request failed: 401",
      additionalFailures: [
        { upstream: "heatmap", status: 500, message: "Request failed: 500" },
        { upstream: "subscription-trend", status: "timeout", message: "timed out" },
      ],
    });
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain("secret-access-token");
  });

  it("keeps the single-failure log shape without additionalFailures", async () => {
    mockByPath({ summary: { status: 500 } });

    const response = (await GET(makeRequest())) as unknown as { status: number };

    expect(response.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: 500,
      message: "Request failed: 500",
    });
  });

  // ABL：兩支上游共用同一 Error 實例時，排除選中者須比對 entry 而非 reason
  it("logs the other failure even when both share one Error instance", async () => {
    const shared = new Error("fetch failed");
    mockByPath({
      summary: { reject: shared },
      heatmap: { reject: shared },
    });

    const response = (await GET(makeRequest())) as unknown as { status: number };

    expect(response.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: null,
      message: "fetch failed",
      additionalFailures: [{ upstream: "heatmap", status: null, message: "fetch failed" }],
    });
  });
});
