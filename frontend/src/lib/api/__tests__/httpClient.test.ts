import {
  ensureSession,
  fetchWithRefresh,
  httpClient,
  parseRetryAfterMs,
  resolveApiBaseUrl,
  __resetSessionRefreshForTesting,
} from "../httpClient";

// 第 6 輪審查 CH N1
describe("parseRetryAfterMs", () => {
  it("parses delta-seconds and HTTP-date, rejects garbage", () => {
    const now = Date.parse("2026-12-11T00:00:00Z");
    expect(parseRetryAfterMs("30", now)).toBe(30_000);
    expect(parseRetryAfterMs(" 0 ", now)).toBe(0);
    expect(parseRetryAfterMs("Fri, 11 Dec 2026 00:00:45 GMT", now)).toBe(45_000);
    expect(parseRetryAfterMs("Thu, 10 Dec 2026 23:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
    expect(parseRetryAfterMs("", now)).toBeUndefined();
    expect(parseRetryAfterMs("soon", now)).toBeUndefined();
    expect(parseRetryAfterMs("-5", now)).toBeUndefined();
  });
});

// 測試環境可能沒有 Response 全域（HP 合成 503 用）
if (typeof globalThis.Response === "undefined") {
  globalThis.Response = class {
    status: number;
    ok: boolean;
    headers = new Headers({ "content-type": "application/json" });
    constructor(
      private body: string,
      init?: { status?: number }
    ) {
      this.status = init?.status ?? 200;
      this.ok = this.status >= 200 && this.status < 300;
    }
    async json() {
      return JSON.parse(this.body);
    }
    async text() {
      return this.body;
    }
  } as unknown as typeof Response;
}

global.fetch = jest.fn();
const mockFetch = global.fetch as jest.MockedFunction<typeof fetch>;

const jsonResponse = <T>(data: T, status = 200, contentType = "application/json"): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(contentType ? { "content-type": contentType } : undefined),
    json: async () => data,
    text: async () => JSON.stringify(data),
  }) as Response;

const textResponse = (text: string, status = 200, contentType = "text/plain"): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(contentType ? { "content-type": contentType } : undefined),
    json: async () => ({ message: text }),
    text: async () => text,
  }) as Response;

describe("httpClient", () => {
  const originalEnv = process.env;
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  let cookieStore = "";

  beforeEach(() => {
    jest.clearAllMocks();
    // AAJ：clearAllMocks 不清 Once 佇列與併發測試留下的 mockImplementation
    mockFetch.mockReset();
    __resetSessionRefreshForTesting();
    window.localStorage.removeItem("logout_pending");
    jest.useRealTimers();
    process.env = { ...originalEnv, NODE_ENV: "test" };
    cookieStore = "session=test-cookie";

    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => cookieStore,
      set: (value: string) => {
        cookieStore = value;
      },
    });

    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    }
  });

  afterAll(() => {
    process.env = originalEnv;
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    }
  });

  it("makes a successful GET request with default JSON headers", async () => {
    const payload = { id: 1, name: "Test" };
    mockFetch.mockResolvedValueOnce(jsonResponse(payload));

    const result = await httpClient("/test");

    expect(result).toEqual(payload);
    expect(mockFetch).toHaveBeenCalledWith(
      "/test",
      expect.objectContaining({
        credentials: "include",
        signal: expect.any(AbortSignal),
      })
    );

    const requestConfig = mockFetch.mock.calls[0]?.[1] as RequestInit;
    const headers = requestConfig.headers as Headers;
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("applies default request options when options are explicitly undefined", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await httpClient("/explicit-undefined", undefined);

    const requestConfig = mockFetch.mock.calls[0]?.[1] as RequestInit;
    expect(requestConfig.credentials).toBe("include");
  });

  it("normalizes relative endpoints without leading slash", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }));

    await httpClient("test");

    expect(mockFetch).toHaveBeenCalledWith("/test", expect.any(Object));
  });

  it("keeps absolute URLs unchanged", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }));

    await httpClient("https://example.com/health");

    expect(mockFetch).toHaveBeenCalledWith("https://example.com/health", expect.any(Object));
  });

  it("merges custom headers and keeps caller content-type", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }));

    await httpClient("/test", {
      headers: {
        "Content-Type": "text/plain",
        "X-Custom-Header": "value",
      },
      credentials: "same-origin",
    });

    const requestConfig = mockFetch.mock.calls[0]?.[1] as RequestInit;
    const headers = requestConfig.headers as Headers;
    expect(headers.get("Content-Type")).toBe("text/plain");
    expect(headers.get("X-Custom-Header")).toBe("value");
    expect(requestConfig.credentials).toBe("same-origin");
  });

  it("does not set content-type for FormData bodies", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }));
    const formData = new FormData();
    formData.set("name", "alice");

    await httpClient("/upload", { method: "POST", body: formData });

    const requestConfig = mockFetch.mock.calls[0]?.[1] as RequestInit;
    const headers = requestConfig.headers as Headers;
    expect(headers.has("Content-Type")).toBe(false);
  });

  // WJ（TYP-4）：成功回應非 JSON 不再以字串冒充 T，合成 502
  // （AuthContext 當暫時性不登出，與舊 TypeError 路徑一致）
  it("rejects non-JSON success responses as INVALID_RESPONSE 502", async () => {
    mockFetch.mockResolvedValueOnce(textResponse("<html>challenge</html>", 200, "text/html"));
    mockFetch.mockResolvedValueOnce(textResponse("No header response", 200, ""));

    await expect(httpClient("/text")).rejects.toMatchObject({
      status: 502,
      code: "INVALID_RESPONSE",
      details: { status: 200, contentType: "text/html" },
    });
    await expect(httpClient("/no-header")).rejects.toMatchObject({
      status: 502,
      code: "INVALID_RESPONSE",
    });
  });

  it("rejects malformed JSON success responses as INVALID_RESPONSE 502", async () => {
    const badJson = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => {
        throw new SyntaxError("Unexpected end of JSON input");
      },
      text: async () => "",
    } as unknown as Response;
    mockFetch.mockResolvedValueOnce(badJson);

    await expect(httpClient("/bad-json")).rejects.toMatchObject({
      status: 502,
      code: "INVALID_RESPONSE",
    });
  });

  // WJ（TYP-4）：錯誤回應壞 JSON 保留原 status，不變 SyntaxError 登出
  it("keeps original status when error response body is malformed JSON", async () => {
    const badJson503 = {
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => {
        throw new SyntaxError("Unexpected end of JSON input");
      },
      text: async () => "",
    } as unknown as Response;
    mockFetch.mockResolvedValueOnce(badJson503);

    await expect(httpClient("/down")).rejects.toMatchObject({
      status: 503,
      message: "Request failed with status 503",
    });
  });

  // WJ（TYP-4）：401 帶壞 JSON 仍先 refresh，refresh 成功重試拿到正常回應
  it("still refreshes on 401 with malformed JSON body", async () => {
    const badJson401 = {
      ok: false,
      status: 401,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
      text: async () => "",
    } as unknown as Response;
    mockFetch.mockResolvedValueOnce(badJson401);
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true })); // refresh
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 1 }));

    await expect(httpClient("/secure")).resolves.toEqual({ id: 1 });
  });

  it("returns undefined for 204 and rejects empty 200 body", async () => {
    mockFetch.mockResolvedValueOnce(textResponse("", 204, ""));
    await expect(httpClient("/empty")).resolves.toBeUndefined();

    mockFetch.mockResolvedValueOnce(textResponse("", 200, ""));
    await expect(httpClient("/empty-200")).rejects.toMatchObject({
      status: 502,
      code: "INVALID_RESPONSE",
    });
  });

  // WJ（TYP-4）：validate 形狀不符用實際 status（合約錯誤不合成 5xx）
  it("enforces validate guard on success responses", async () => {
    const isShape = (data: unknown): data is { id: number } =>
      !!data && typeof data === "object" && typeof (data as { id?: unknown }).id === "number";

    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 1 }));
    await expect(httpClient("/ok", { validate: isShape })).resolves.toEqual({ id: 1 });

    mockFetch.mockResolvedValueOnce(jsonResponse({ nope: true }));
    await expect(httpClient("/bad-shape", { validate: isShape })).rejects.toMatchObject({
      status: 200,
      code: "INVALID_RESPONSE",
    });

    // 204 也要過 validate，不能用 undefined 冒充 T
    mockFetch.mockResolvedValueOnce(textResponse("", 204, ""));
    await expect(httpClient("/no-content", { validate: isShape })).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("returns API error message from JSON payload", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Not found" }, 404));

    await expect(httpClient("/test")).rejects.toThrow("Not found");
  });

  it("falls back to status-based error message when payload has no error or message", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ code: "X" }, 500));
    mockFetch.mockResolvedValueOnce(textResponse("bad gateway", 502, "text/plain"));

    await expect(httpClient("/test-500")).rejects.toThrow("Request failed with status 500");
    await expect(httpClient("/test-502")).rejects.toThrow("Request failed with status 502");
  });

  // 第 6 輪審查 CF：後端多用 error 欄位，優先 error、其次 message
  it("prefers payload error over message", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Internal error" }, 500));
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ error: "Internal Server Error", message: "stack detail" }, 500)
    );
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "", message: "Fallback msg" }, 400));
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: { nested: true } }, 400));

    await expect(httpClient("/a")).rejects.toThrow("Internal error");
    await expect(httpClient("/b")).rejects.toThrow("Internal Server Error");
    await expect(httpClient("/c")).rejects.toThrow("Fallback msg");
    await expect(httpClient("/d")).rejects.toThrow("Request failed with status 400");
  });

  // 第 6 輪審查 CF：429 以本地化訊息取代後端英文技術字串，語系依網址前綴
  it("maps 429 to a localized message based on the URL locale", async () => {
    const rateLimited = { error: "Too many requests, please try again later." };
    mockFetch.mockResolvedValueOnce(jsonResponse(rateLimited, 429));
    window.history.pushState({}, "", "/dashboard/viewer");
    await expect(httpClient("/rl")).rejects.toMatchObject({
      status: 429,
      message: "請求過於頻繁，請稍後再試。",
    });

    mockFetch.mockResolvedValueOnce(jsonResponse(rateLimited, 429));
    window.history.pushState({}, "", "/en/dashboard/viewer");
    await expect(httpClient("/rl")).rejects.toMatchObject({
      status: 429,
      message: "Too many requests. Please try again later.",
    });
    window.history.pushState({}, "", "/");
  });

  // 第 6 輪審查 CH N1：429 的 Retry-After 帶進 HttpClientError，供輪詢退避
  it("exposes Retry-After on the thrown error", async () => {
    const response = jsonResponse({ error: "Too many" }, 429);
    response.headers.set("Retry-After", "42");
    mockFetch.mockResolvedValueOnce(response);
    await expect(httpClient("/rl")).rejects.toMatchObject({ status: 429, retryAfterMs: 42_000 });

    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Too many" }, 429));
    await expect(httpClient("/rl")).rejects.toMatchObject({
      status: 429,
      retryAfterMs: undefined,
    });
  });

  it("logs unauthorized warning in development", async () => {
    process.env = { ...process.env, NODE_ENV: "development" };
    const infoSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    // review-r4-AD: 401 會先嘗試 refresh，refresh 也 401 才丟原錯誤
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Missing refresh token" }, 401));

    await expect(httpClient("/secure")).rejects.toThrow("Unauthorized");
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/auth/refresh",
      expect.objectContaining({ method: "POST", credentials: "include" })
    );

    expect(warnSpy).toHaveBeenCalledWith("[API]", "Unauthorized access request to:", "/secure");
    infoSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("refreshes session on 401 and retries the original request once (review-r4-AD)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "refreshed" }, 200));
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }, 200));

    await expect(httpClient("/secure")).resolves.toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[2][0]).toBe("/secure");
  });

  // 第 6 輪審查 HP：refresh 暫時失敗（502）丟 503，不誤判登出
  it("throws 503 when refresh fails transiently, not 401 (HP)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "bad gateway" }, 502));

    await expect(httpClient("/secure")).rejects.toMatchObject({ status: 503 });
  });

  // WJ（TYP-4）：refresh 回 HTML 200 不是成功，當暫時失敗不誤判登出
  it("throws 503 when refresh returns HTML 200, not 401 (WJ)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(textResponse("<html>challenge</html>", 200, "text/html"));

    await expect(httpClient("/secure")).rejects.toMatchObject({
      status: 503,
      code: "SESSION_REFRESH_UNAVAILABLE",
    });
    expect(mockFetch).toHaveBeenCalledTimes(2); // 不重打原請求
  });

  // 第 6 輪審查 HT：fetchWithRefresh 的 HP 分支回歸測試
  it("fetchWithRefresh returns synthetic 503 when refresh fails with 502 (HT)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "bad gateway" }, 502));

    const res = await fetchWithRefresh("/secure");
    expect(res.status).toBe(503);
    expect(mockFetch).toHaveBeenCalledTimes(2); // 不重打原請求
  });

  it("fetchWithRefresh returns 503 when refresh fetch rejects (HT)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

    const res = await fetchWithRefresh("/secure");
    expect(res.status).toBe(503);
  });

  it("fetchWithRefresh returns original 401 when refresh is 403 (HT)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "forbidden" }, 403));

    const res = await fetchWithRefresh("/secure");
    expect(res.status).toBe(401);
  });

  // ABR（ABM 殘餘）：fetchWithRefresh 預設逾時，blob 下載卡住不再
  // 讓按鈕永遠停用；同一 signal 貫穿首打與 refresh 後重打。
  it("fetchWithRefresh adds a 60s timeout signal when caller passes none (ABR)", async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, "timeout");
    try {
      mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
      mockFetch.mockResolvedValueOnce(jsonResponse({ message: "refreshed" }, 200));
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }, 200));

      const init: RequestInit = { credentials: "include" };
      const res = await fetchWithRefresh("/secure", init);

      expect(res.status).toBe(200);
      // 60 秒預設逾時只建一次（ensureSession 自身 10 秒另計）
      expect(timeoutSpy).toHaveBeenCalledWith(60_000);
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);
      const firstSignal = (mockFetch.mock.calls[0][1] as RequestInit).signal;
      const retrySignal = (mockFetch.mock.calls[2][1] as RequestInit).signal;
      expect(firstSignal).toBeInstanceOf(AbortSignal);
      expect(retrySignal).toBe(firstSignal);
      // 不改動呼叫端的 init
      expect(init).toEqual({ credentials: "include" });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("fetchWithRefresh keeps caller signal as-is without adding timeout (ABR)", async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, "timeout");
    try {
      const controller = new AbortController();
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }, 200));

      await fetchWithRefresh("/secure", { signal: controller.signal });

      expect(timeoutSpy).not.toHaveBeenCalledWith(60_000);
      expect((mockFetch.mock.calls[0][1] as RequestInit).signal).toBe(controller.signal);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("fetchWithRefresh retry rejects when timeout expires during refresh (ABR)", async () => {
    const controller = new AbortController();
    const timeoutSpy = jest
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms: number) =>
        ms === 60_000 ? controller.signal : new AbortController().signal
      );
    try {
      mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
      // refresh 期間預算到期：ensureSession 不受此 signal 控制、
      // 照常完成，重打帶已 abort 的 signal 立即 reject 不掛住
      mockFetch.mockImplementationOnce(async () => {
        controller.abort(new DOMException("timed out", "TimeoutError"));
        return jsonResponse({ message: "refreshed" }, 200);
      });
      mockFetch.mockImplementationOnce(async (_input, init) => {
        if ((init as RequestInit).signal?.aborted) {
          throw (init as RequestInit).signal?.reason;
        }
        return jsonResponse({ ok: true }, 200);
      });

      await expect(fetchWithRefresh("/secure")).rejects.toMatchObject({ name: "TimeoutError" });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("concurrent 401s share a single refresh (review-r4-AD)", async () => {
    mockFetch.mockImplementation(async (input) => {
      if (String(input).includes("/api/auth/refresh")) {
        return jsonResponse({ message: "refreshed" }, 200);
      }
      // 第一次（未帶新 cookie 的模擬）回 401，重試回 200：
      // 用呼叫次數區分，/a 與 /b 各自第一次 401
      const callsForUrl = mockFetch.mock.calls.filter((c) => c[0] === input).length;
      return callsForUrl <= 1
        ? jsonResponse({ message: "Unauthorized" }, 401)
        : jsonResponse({ ok: true }, 200);
    });

    const [a, b] = await Promise.all([httpClient("/a"), httpClient("/b")]);

    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    const refreshCalls = mockFetch.mock.calls.filter((c) =>
      String(c[0]).includes("/api/auth/refresh")
    );
    expect(refreshCalls).toHaveLength(1);
  });

  // 第 6 輪審查 AAP（AAJ 殘餘）：refresh fetch 同步拋錯時 IIFE 在賦值前
  // 就跑完 finally 清除，賦值把已 settle 的 transient 寫回 refreshPromise
  // 卡死、永不重試。修後同步拋錯仍合成 transient，但下次呼叫可重試；
  // 同一同步區塊內的併發呼叫仍共用同一次 refresh。
  it.each<[string, () => Promise<Response>]>([
    [
      "throws synchronously",
      () => {
        throw new TypeError("sync boom");
      },
    ],
    ["rejects", () => Promise.reject(new TypeError("fetch failed"))],
  ])("does not cache transient when refresh fetch %s (AAP)", async (_label, fail) => {
    mockFetch.mockImplementationOnce(fail);

    const first = ensureSession();
    expect(ensureSession()).toBe(first);
    expect(await first).toBe("transient");

    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "refreshed" }, 200));
    expect(await ensureSession()).toBe("ok");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("retries refresh on next request after synchronous refresh throw (AAP)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    mockFetch.mockImplementationOnce(() => {
      throw new TypeError("sync boom");
    });

    await expect(httpClient("/secure")).rejects.toMatchObject({
      status: 503,
      code: "SESSION_REFRESH_UNAVAILABLE",
    });

    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "refreshed" }, 200));
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }, 200));

    await expect(httpClient("/secure")).resolves.toEqual({ ok: true });
    const refreshCalls = mockFetch.mock.calls.filter((c) =>
      String(c[0]).includes("/api/auth/refresh")
    );
    expect(refreshCalls).toHaveLength(2);
  });

  // AAP：清除守衛只在 __reset 後有用——舊一輪 settle 不可清掉新一輪的
  // 共用 promise，否則新一輪進行中會再打一次 refresh。
  it("stale refresh settle does not clear current refresh after reset (AAP)", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    mockFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        })
    );

    const stale = ensureSession();
    __resetSessionRefreshForTesting();
    const current = ensureSession();

    resolvers[0](jsonResponse({ error: "bad gateway" }, 502));
    await expect(stale).resolves.toBe("transient");
    expect(ensureSession()).toBe(current);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    resolvers[1](jsonResponse({ message: "refreshed" }, 200));
    await expect(current).resolves.toBe("ok");
  });

  // AAP：成功後清除的主路徑——10 秒窗內不重打，窗外（約 1 小時後過期）
  // 必須能再 refresh，不可被已 settle 的 promise 卡住。
  it("refreshes again after the 10s success window expires (AAP)", async () => {
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      mockFetch.mockResolvedValueOnce(jsonResponse({ message: "refreshed" }, 200));
      expect(await ensureSession()).toBe("ok");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_009_999);
      expect(await ensureSession()).toBe("ok");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_010_000);
      mockFetch.mockResolvedValueOnce(jsonResponse({ message: "refreshed" }, 200));
      expect(await ensureSession()).toBe("ok");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not refresh when the refresh endpoint itself returns 401 (review-r4-AD)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Invalid refresh token" }, 401));

    await expect(httpClient("/api/auth/refresh", { method: "POST" })).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("handles timeout aborts with a stable timeout message", async () => {
    jest.useFakeTimers();
    process.env = { ...process.env, NODE_ENV: "development" };
    const infoSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

    mockFetch.mockImplementationOnce((_, init) => {
      return new Promise((_, reject) => {
        const abortError = new Error("Aborted");
        abortError.name = "AbortError";
        const signal = init?.signal as AbortSignal;
        signal.addEventListener("abort", () => reject(abortError));
      }) as Promise<Response>;
    });

    const request = httpClient("/slow", { timeout: 10 });
    jest.advanceTimersByTime(20);

    // VV（ERR-4）：逾時帶 code 供在地化，但不是 HttpClientError、
    // 不帶 status（AuthContext/useChartData 行為不變），訊息維持原文
    await expect(request).rejects.toMatchObject({
      name: "RequestTimeoutError",
      code: "REQUEST_TIMEOUT",
      message: "Request timed out. Server may be starting up, please try again.",
    });
    await expect(request).rejects.not.toHaveProperty("status");
    expect(infoSpy).toHaveBeenCalledWith("[API]", "GET /slow");
    expect(errorSpy).not.toHaveBeenCalled();
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  // 第 6 輪審查 VQ（ARC-6）：呼叫端 signal 要與內部 timeout 合併，
  // 以前被覆蓋，React Query 取消完全沒作用。
  it("aborts the fetch when the caller signal aborts, rethrowing AbortError", async () => {
    const caller = new AbortController();
    mockFetch.mockImplementationOnce((_, init) => {
      return new Promise((_, reject) => {
        const signal = init?.signal as AbortSignal;
        signal.addEventListener("abort", () => {
          const abortError = new Error("Aborted");
          abortError.name = "AbortError";
          reject(abortError);
        });
      }) as Promise<Response>;
    });

    const request = httpClient("/slow", { signal: caller.signal, timeout: 60_000 });
    caller.abort();

    // 呼叫端取消原樣拋 AbortError，不換成逾時訊息（React Query 據此認取消）
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects immediately when the caller signal is already aborted", async () => {
    const caller = new AbortController();
    caller.abort();
    mockFetch.mockImplementationOnce((_, init) => {
      const signal = init?.signal as AbortSignal;
      if (signal.aborted) {
        const abortError = new Error("Aborted");
        abortError.name = "AbortError";
        return Promise.reject(abortError);
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    });

    await expect(httpClient("/slow", { signal: caller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("exposes backend error code/details/statusText on HttpClientError", async () => {
    const response = jsonResponse(
      { error: "Re-auth required", code: "TWITCH_REAUTH_REQUIRED", details: "x" },
      403
    );
    (response as { statusText?: string }).statusText = "Forbidden";
    mockFetch.mockResolvedValueOnce(response);

    await expect(httpClient("/test")).rejects.toMatchObject({
      status: 403,
      code: "TWITCH_REAUTH_REQUIRED",
      details: "x",
      statusText: "Forbidden",
    });
  });

  it("rethrows network failures and logs errors in development", async () => {
    process.env = { ...process.env, NODE_ENV: "development" };
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const infoSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const networkError = new Error("Network failure");
    mockFetch.mockRejectedValueOnce(networkError);

    await expect(httpClient("/test", { method: "POST", skipAuth: true })).rejects.toThrow(
      "Network failure"
    );

    expect(infoSpy).toHaveBeenCalledWith("[API]", "POST /test");
    expect(errorSpy).toHaveBeenCalledWith("[API]", "API Request Error:", networkError);
    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it("suppresses error logging for configured silent statuses", async () => {
    process.env = { ...process.env, NODE_ENV: "development" };
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "Not found" }, 404));

    await expect(httpClient("/silent-404", { silentStatuses: [404] })).rejects.toThrow("Not found");

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  // AAJ 特徵測試：拆分 httpClient 前先鎖既有語意（舊碼跑綠再拆）
  it("does not refresh on 401 when skipAuth is set (AAJ)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401));

    await expect(httpClient("/secure", { skipAuth: true })).rejects.toMatchObject({ status: 401 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("throws localized 429 with RATE_LIMITED when refresh is rate limited (AAJ)", async () => {
    window.history.pushState({}, "", "/dashboard/viewer");
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401));
    const refresh = jsonResponse({ error: "Too many" }, 429);
    refresh.headers.set("Retry-After", "7");
    mockFetch.mockResolvedValueOnce(refresh);

    await expect(httpClient("/secure")).rejects.toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
      retryAfterMs: 7_000,
      message: "請求過於頻繁，請稍後再試。",
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    window.history.pushState({}, "", "/");
  });

  it("preserves the original 401 error when refresh is unauthorized (AAJ)", async () => {
    const original = jsonResponse(
      { error: "Original unauthorized", code: "ORIGINAL_CODE", details: { a: 1 } },
      401
    );
    (original as { statusText?: string }).statusText = "Unauthorized";
    mockFetch.mockResolvedValueOnce(original);
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Missing refresh token" }, 401));

    await expect(httpClient("/secure")).rejects.toMatchObject({
      status: 401,
      message: "Original unauthorized",
      code: "ORIGINAL_CODE",
      details: { a: 1 },
      statusText: "Unauthorized",
    });
  });

  it("does not loop when the retry after refresh is still 401 (AAJ)", async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "First", code: "FIRST" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "refreshed" }, 200));
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Second", code: "SECOND" }, 401));

    await expect(httpClient("/secure")).rejects.toMatchObject({ status: 401, code: "SECOND" });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("parses +json content types as JSON (AAJ)", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ id: 1 }, 200, "application/problem+json; charset=utf-8")
    );

    await expect(httpClient("/problem")).resolves.toEqual({ id: 1 });
  });

  it("rethrows non-SyntaxError body read failures unchanged (AAJ)", async () => {
    const disconnect = new TypeError("network disconnected");
    const response = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => {
        throw disconnect;
      },
      text: async () => "",
    } as unknown as Response;
    mockFetch.mockResolvedValueOnce(response);

    await expect(httpClient("/dropped")).rejects.toBe(disconnect);
  });

  it("does not call validate on error or non-JSON success responses (AAJ)", async () => {
    let validateCalls = 0;
    const validate = (data: unknown): data is { id: number } => {
      validateCalls++;
      return true;
    };
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Not found" }, 404));
    await expect(httpClient<{ id: number }>("/missing", { validate })).rejects.toMatchObject({
      status: 404,
    });
    expect(validateCalls).toBe(0);

    // 非 JSON 成功先合成 502，validate 不可先跑（否則變實際 status 200）
    mockFetch.mockResolvedValueOnce(textResponse("<html>challenge</html>", 200, "text/html"));
    await expect(httpClient<{ id: number }>("/html", { validate })).rejects.toMatchObject({
      status: 502,
      code: "INVALID_RESPONSE",
    });
    expect(validateCalls).toBe(0);
  });

  it("returns undefined for 204/205 without reading the body (AAJ)", async () => {
    for (const status of [204, 205]) {
      const json = jest.fn(async () => ({ id: 1 }));
      const text = jest.fn(async () => "body");
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status,
        headers: new Headers({ "content-type": "application/json" }),
        json,
        text,
      } as unknown as Response);

      await expect(httpClient(`/empty-${status}`)).resolves.toBeUndefined();
      expect(json).not.toHaveBeenCalled();
      expect(text).not.toHaveBeenCalled();
    }
  });

  it("does not leak internal options into the fetch init (AAJ)", async () => {
    const caller = new AbortController();
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 1 }));

    await httpClient("/ok", {
      method: "POST",
      body: "{}",
      signal: caller.signal,
      timeout: 5_000,
      skipAuth: true,
      silentStatuses: [404],
      validate: (data): data is { id: number } => true,
    });

    const init = mockFetch.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(init).not.toHaveProperty("timeout");
    expect(init).not.toHaveProperty("skipAuth");
    expect(init).not.toHaveProperty("silentStatuses");
    expect(init).not.toHaveProperty("validate");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal).not.toBe(caller.signal);
  });

  it("times out while reading a stalled body (AAJ)", async () => {
    jest.useFakeTimers();
    mockFetch.mockImplementationOnce((_, init) => {
      const signal = init?.signal as AbortSignal;
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: () =>
          new Promise((_, reject) => {
            const onAbort = () => {
              const abortError = new Error("Aborted");
              abortError.name = "AbortError";
              reject(abortError);
            };
            // 真實 body 讀取在 signal 已 abort 時立即 reject
            if (signal.aborted) {
              onAbort();
            } else {
              signal.addEventListener("abort", onAbort);
            }
          }),
        text: async () => "",
      } as unknown as Response);
    });

    const request = httpClient("/stalled-body", { timeout: 10 });
    // 先讓 fetch resolve、body 讀取開始，逾時才必須靠 attempt 的 timer
    // 在讀取途中觸發（漏 await parseResponseBody 會先清 timer 而掛死）
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
    jest.advanceTimersByTime(20);

    await expect(request).rejects.toMatchObject({
      name: "RequestTimeoutError",
      code: "REQUEST_TIMEOUT",
    });
  });

  it("still reports timeout when the caller aborts after the timeout fired (AAJ)", async () => {
    jest.useFakeTimers();
    const caller = new AbortController();
    mockFetch.mockImplementationOnce((_, init) => {
      return new Promise((_, reject) => {
        const signal = init?.signal as AbortSignal;
        signal.addEventListener("abort", () => {
          const abortError = new Error("Aborted");
          abortError.name = "AbortError";
          reject(abortError);
        });
      }) as Promise<Response>;
    });

    const request = httpClient("/slow", { signal: caller.signal, timeout: 10 });
    jest.advanceTimersByTime(20);
    caller.abort();

    await expect(request).rejects.toMatchObject({ name: "RequestTimeoutError" });
  });

  it("maps a bare AbortError to RequestTimeoutError (AAJ)", async () => {
    const abortError = new Error("Aborted");
    abortError.name = "AbortError";
    mockFetch.mockRejectedValueOnce(abortError);

    await expect(httpClient("/aborted")).rejects.toMatchObject({
      name: "RequestTimeoutError",
      code: "REQUEST_TIMEOUT",
    });
  });

  it("internal timeout still fires when a caller signal is present (AAJ)", async () => {
    jest.useFakeTimers();
    const caller = new AbortController();
    mockFetch.mockImplementationOnce((_, init) => {
      return new Promise((_, reject) => {
        const signal = init?.signal as AbortSignal;
        signal.addEventListener("abort", () => {
          const abortError = new Error("Aborted");
          abortError.name = "AbortError";
          reject(abortError);
        });
      }) as Promise<Response>;
    });

    const request = httpClient("/slow", { signal: caller.signal, timeout: 10 });
    jest.advanceTimersByTime(20);

    await expect(request).rejects.toMatchObject({ name: "RequestTimeoutError" });
    expect(caller.signal.aborted).toBe(false);
  });

  it("logs synthetic refresh 503 unless silenced (AAJ)", async () => {
    process.env = { ...process.env, NODE_ENV: "development" };
    const infoSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "bad gateway" }, 502));
    await expect(httpClient("/secure")).rejects.toMatchObject({ status: 503 });
    expect(errorSpy).toHaveBeenCalledTimes(1);

    __resetSessionRefreshForTesting();
    errorSpy.mockClear();
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "bad gateway" }, 502));
    await expect(httpClient("/secure", { silentStatuses: [503] })).rejects.toMatchObject({
      status: 503,
    });
    expect(errorSpy).not.toHaveBeenCalled();

    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("caller abort during refresh rethrows the synthetic 503 without logging (AAJ)", async () => {
    process.env = { ...process.env, NODE_ENV: "development" };
    const infoSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const caller = new AbortController();

    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401));
    mockFetch.mockImplementationOnce(async () => {
      caller.abort();
      return jsonResponse({ error: "bad gateway" }, 502);
    });

    await expect(httpClient("/secure", { signal: caller.signal })).rejects.toMatchObject({
      status: 503,
      code: "SESSION_REFRESH_UNAVAILABLE",
    });
    expect(errorSpy).not.toHaveBeenCalled();

    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("logs info once and reuses config on the refresh retry (AAJ)", async () => {
    process.env = { ...process.env, NODE_ENV: "development" };
    const infoSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    mockFetch.mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401));
    mockFetch.mockResolvedValueOnce(jsonResponse({ message: "refreshed" }, 200));
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }, 200));

    await expect(
      httpClient("/secure", { method: "POST", body: JSON.stringify({ a: 1 }) })
    ).resolves.toEqual({ ok: true });

    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith("[API]", "POST /secure");
    expect(warnSpy).not.toHaveBeenCalled();
    const firstInit = mockFetch.mock.calls[0]?.[1] as RequestInit;
    const retryInit = mockFetch.mock.calls[2]?.[1] as RequestInit;
    expect(retryInit.method).toBe(firstInit.method);
    expect(retryInit.body).toBe(firstInit.body);
    expect(retryInit.headers).toBe(firstInit.headers);
    expect(retryInit.signal).not.toBe(firstInit.signal);

    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("resolves backend API base URL by environment priority", () => {
    process.env.NEXT_PUBLIC_BACKEND_URL = "https://backend.example.com";
    process.env.NEXT_PUBLIC_API_URL = "https://api.example.com";
    expect(resolveApiBaseUrl(false)).toBe("https://backend.example.com");

    delete process.env.NEXT_PUBLIC_BACKEND_URL;
    expect(resolveApiBaseUrl(false)).toBe("https://api.example.com");

    delete process.env.NEXT_PUBLIC_API_URL;
    process.env = { ...process.env, NODE_ENV: "production" };
    expect(resolveApiBaseUrl(false)).toBe("");

    process.env = { ...process.env, NODE_ENV: "test" };
    expect(resolveApiBaseUrl(false)).toBe("http://localhost:4000");
    expect(resolveApiBaseUrl(true)).toBe("");
  });
});
