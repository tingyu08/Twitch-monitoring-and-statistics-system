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
    expect(response.body).toEqual({ error: "Upstream timeout" });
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

      const response = (await GET(request)) as unknown as { status: number };

      expect(response.status).toBe(400);
      expect(global.fetch).not.toHaveBeenCalled();
    }
  );
});
