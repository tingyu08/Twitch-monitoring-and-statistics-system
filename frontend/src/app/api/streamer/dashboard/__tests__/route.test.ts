// 第 6 輪審查 BX：上游失敗要留 server log，但不能記 cookie/body。
jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown, init?: { status?: number; headers?: Record<string, string> }) => ({
      body,
      status: init?.status ?? 200,
      headers: init?.headers,
    })),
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

  // 第 6 輪審查 BZ：帶 cookie 的上游請求不可進 Next Data Cache；瀏覽器端仍 private 快取
  it("fetches upstream with no-store and keeps private Cache-Control", async () => {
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
    expect(response.headers["Cache-Control"]).toBe(
      "private, max-age=30, stale-while-revalidate=30"
    );
  });
});
