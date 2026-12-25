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
    expect(errorSpy).toHaveBeenCalledWith("[Streamer Dashboard] Upstream request failed", {
      status: 500,
      message: "Request failed: 500",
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
