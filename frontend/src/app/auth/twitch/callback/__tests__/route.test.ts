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

import { createHmac } from "crypto";
import { GET } from "../route";

function makeRequest(headers: Record<string, string> = {}) {
  const url = new URL("https://app.example/auth/twitch/callback?code=abc&state=s1");
  return {
    url: url.toString(),
    nextUrl: url,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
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

    const response = (await GET(makeRequest())) as unknown as {
      location: string;
      headers: Map<string, string>;
    };

    expect(response.location).toBe("https://app.example/?authError=invalid_grant");
    // YC：錯誤導向也須帶 no-store（字面量鎖 wire 值）
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
  });

  // YC：交換成功（帶 token cookie 的回應）同樣須帶 no-store
  it("redirects to dashboard with no-store when token exchange succeeds", async () => {
    mockFetchResponse(200, { accessToken: "at", refreshToken: "rt" });

    const response = (await GET(makeRequest())) as unknown as {
      location: string;
      headers: Map<string, string>;
    };

    expect(response.location).toBe("https://app.example/dashboard/viewer");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
  });

  // ZH：409 ACCOUNT_STATE_CHANGED（登入途中帳號狀態改變）專屬提示，不落通用文案
  it("redirects with authError=account_state_changed when backend reports 409 ACCOUNT_STATE_CHANGED", async () => {
    mockFetchResponse(409, { code: "ACCOUNT_STATE_CHANGED", message: "changed" });

    const response = (await GET(makeRequest())) as unknown as {
      location: string;
      headers: Map<string, string>;
    };

    expect(response.location).toBe("https://app.example/?authError=account_state_changed");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(console.warn).toHaveBeenCalledWith("[Auth Callback] Account state changed during login");
    expect(console.error).not.toHaveBeenCalled();
  });

  // ZH：status 與 code 須雙重吻合才分流，錯配維持 exchange_failed
  it.each([
    ["409 without ACCOUNT_STATE_CHANGED code", 409, { message: "conflict" }],
    ["400 with ACCOUNT_STATE_CHANGED code", 400, { code: "ACCOUNT_STATE_CHANGED" }],
    ["409 with INVALID_GRANT code", 409, { code: "INVALID_GRANT" }],
  ])("keeps exchange_failed for %s", async (_label, status, body) => {
    mockFetchResponse(status, body);

    const response = (await GET(makeRequest())) as unknown as { location: string };

    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
  });

  // ZH：409 body 非 JSON（json() reject）由 catch 落 exchange_failed，不變 server_error
  it("keeps exchange_failed when 409 body is not JSON", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: jest.fn().mockRejectedValue(new SyntaxError("not json")),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as { location: string };

    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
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

  // 第 6 輪審查 DB：交換 token 加逾時，逾時導回 exchange_failed
  // 第 6 輪審查 DC/YQ：預設逾時 75 秒，涵蓋後端慢路徑大半（token 約 20 秒 +
  // userinfo 20 秒 x 最多 3 次加退避約 61 秒，合計約 81 秒再加 DB，可超過預設）
  it("redirects with exchange_failed when the token exchange times out", async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, "timeout");
    const fetchMock = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    global.fetch = fetchMock as never;

    const response = (await GET(makeRequest())) as unknown as { location: string };

    expect(timeoutSpy).toHaveBeenCalledWith(75_000);
    expect(fetchMock.mock.calls[0][1].signal).toBeDefined();
    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
    expect(console.error).toHaveBeenCalledWith("[Auth Callback] Token exchange timed out");
  });

  // 第 6 輪審查 VH：設定共用密鑰時帶客戶端 IP 與 HMAC 簽章給後端限流
  it("sends signed client IP headers when EXCHANGE_CLIENT_IP_SECRET is set", async () => {
    const originalSecret = process.env.EXCHANGE_CLIENT_IP_SECRET;
    process.env.EXCHANGE_CLIENT_IP_SECRET = "test-secret";
    try {
      mockFetchResponse(500, {});
      await GET(makeRequest({ "x-forwarded-for": "198.51.100.23, 10.0.0.1" }));
      const headers = (global.fetch as jest.Mock).mock.calls[0][1].headers;
      expect(headers["x-exchange-client-ip"]).toBe("198.51.100.23");
      expect(headers["x-exchange-client-ip-signature"]).toBe(
        createHmac("sha256", "test-secret").update("198.51.100.23").digest("hex")
      );
    } finally {
      if (originalSecret === undefined) {
        delete process.env.EXCHANGE_CLIENT_IP_SECRET;
      } else {
        process.env.EXCHANGE_CLIENT_IP_SECRET = originalSecret;
      }
    }
  });

  // 第 6 輪審查 DC：逾時可用 AUTH_EXCHANGE_TIMEOUT_MS 設定，無效值退回 75 秒預設
  describe("exchange timeout configuration", () => {
    const originalTimeout = process.env.AUTH_EXCHANGE_TIMEOUT_MS;

    afterEach(() => {
      if (originalTimeout === undefined) {
        delete process.env.AUTH_EXCHANGE_TIMEOUT_MS;
      } else {
        process.env.AUTH_EXCHANGE_TIMEOUT_MS = originalTimeout;
      }
    });

    it.each([
      ["90000", 90_000],
      ["abc", 75_000],
      ["0", 75_000],
      ["-5", 75_000],
    ])("AUTH_EXCHANGE_TIMEOUT_MS=%s uses %d ms", async (value, expected) => {
      process.env.AUTH_EXCHANGE_TIMEOUT_MS = value;
      const timeoutSpy = jest.spyOn(AbortSignal, "timeout");
      mockFetchResponse(500, {});

      await GET(makeRequest());

      expect(timeoutSpy).toHaveBeenCalledWith(expected);
    });
  });
});

// 第 6 輪審查 EA：Twitch 回傳的 error / error_description 未驗證，不得偽造 log 行或夾帶 redirect 參數
describe("GET /auth/twitch/callback Twitch error query", () => {
  function makeErrorRequest(params: Record<string, string>) {
    const url = new URL("https://app.example/auth/twitch/callback");
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return {
      url: url.toString(),
      nextUrl: url,
      cookies: { get: () => undefined },
    } as never;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("whitelists error code, strips control chars from description and encodes redirect", async () => {
    global.fetch = jest.fn() as never;
    const response = (await GET(
      makeErrorRequest({
        error: "x&next=https://evil.example\r\nFAKE",
        error_description: `denied\r\n[INFO] forged&line${"a".repeat(500)}`,
      })
    )) as unknown as { location: string };

    expect(response.location).toBe("https://app.example/?authError=unknown_error");
    expect(global.fetch).not.toHaveBeenCalled();
    const logged = (console.error as jest.Mock).mock.calls[0][0] as string;
    expect(logged).not.toMatch(/[\r\n]/);
    expect(logged).not.toContain("evil.example");
    expect(
      logged.startsWith("[Auth Callback] Twitch Error: unknown_error - denied [INFO] forged&line")
    ).toBe(true);
    expect(logged.length).toBeLessThan(260);
  });

  it("keeps whitelisted OAuth error codes such as access_denied", async () => {
    const response = (await GET(
      makeErrorRequest({ error: "access_denied", error_description: "The user denied" })
    )) as unknown as { location: string };

    expect(response.location).toBe("https://app.example/?authError=access_denied");
    expect(console.error).toHaveBeenCalledWith(
      "[Auth Callback] Twitch Error: access_denied - The user denied"
    );
  });
});
