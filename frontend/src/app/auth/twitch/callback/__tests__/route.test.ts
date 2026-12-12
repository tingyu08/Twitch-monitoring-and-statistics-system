// 第 6 輪審查 CN：後端以 400 INVALID_GRANT 表示 code 無效，導回首頁提示重新登入。
jest.mock("next/server", () => ({
  NextResponse: {
    redirect: jest.fn((url: URL) => ({
      location: url.toString(),
      headers: new Map<string, string>(),
      cookies: { set: jest.fn(), delete: jest.fn() },
    })),
  },
}));

jest.mock("@/lib/server/backend-url", () => ({
  resolveBackendOrigin: jest.fn(() => "https://backend.example"),
}));

import { GET } from "../route";

function makeRequest() {
  const url = new URL("https://app.example/auth/twitch/callback?code=abc&state=s1");
  return {
    url: url.toString(),
    nextUrl: url,
    cookies: {
      get: (name: string) => (name === "twitch_auth_state" ? { value: "s1" } : undefined),
    },
  } as never;
}

function mockFetchResponse(status: number, body: unknown) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn().mockResolvedValue(body),
  }) as never;
}

describe("GET /auth/twitch/callback exchange errors", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("redirects with authError=invalid_grant when backend reports INVALID_GRANT", async () => {
    mockFetchResponse(400, { code: "INVALID_GRANT", message: "invalid" });

    const response = (await GET(makeRequest())) as unknown as { location: string };

    expect(response.location).toBe("https://app.example/?authError=invalid_grant");
  });

  it("keeps exchange_failed for other backend failures", async () => {
    mockFetchResponse(500, { message: "Token exchange failed" });

    const response = (await GET(makeRequest())) as unknown as { location: string };

    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
  });

  it("keeps exchange_failed for 400 without INVALID_GRANT code", async () => {
    mockFetchResponse(400, { message: "Invalid redirectUri" });

    const response = (await GET(makeRequest())) as unknown as { location: string };

    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
  });

  // 第 6 輪審查 DB：交換 token 加 10 秒逾時，逾時導回 exchange_failed
  it("redirects with exchange_failed when the token exchange times out", async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, "timeout");
    const fetchMock = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    global.fetch = fetchMock as never;

    const response = (await GET(makeRequest())) as unknown as { location: string };

    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    expect(fetchMock.mock.calls[0][1].signal).toBeDefined();
    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
    expect(console.error).toHaveBeenCalledWith("[Auth Callback] Token exchange timed out");
  });
});
