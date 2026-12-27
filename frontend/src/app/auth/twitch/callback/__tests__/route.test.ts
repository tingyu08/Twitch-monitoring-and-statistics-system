// 後端以 400 INVALID_GRANT 表示 code 無效，導回首頁提示重新登入。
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
import { NextResponse } from "next/server";
import { GET } from "../route";
import { resolveBackendOrigin } from "@/lib/server/backend-url";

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
    // 錯誤導向也須帶 no-store（字面量鎖 wire 值）
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
  });

  // 交換成功（帶 token cookie 的回應）同樣須帶 no-store
  it("redirects to dashboard with no-store when token exchange succeeds", async () => {
    mockFetchResponse(200, { accessToken: "at", refreshToken: "rt" });

    const response = (await GET(makeRequest())) as unknown as {
      location: string;
      headers: Map<string, string>;
    };

    expect(response.location).toBe("https://app.example/dashboard/viewer");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
  });

  // 409 ACCOUNT_STATE_CHANGED（登入途中帳號狀態改變）專屬提示，不落通用文案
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

  // status 與 code 須雙重吻合才分流，錯配維持 exchange_failed
  it.each([
    ["409 without ACCOUNT_STATE_CHANGED code", 409, { message: "conflict" }],
    ["400 with ACCOUNT_STATE_CHANGED code", 400, { code: "ACCOUNT_STATE_CHANGED" }],
    ["409 with INVALID_GRANT code", 409, { code: "INVALID_GRANT" }],
  ])("keeps exchange_failed for %s", async (_label, status, body) => {
    mockFetchResponse(status, body);

    const response = (await GET(makeRequest())) as unknown as { location: string };

    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
  });

  // 400/409 body 非 JSON（json() reject）由 catch 落 exchange_failed，不變 server_error
  it.each([400, 409])("keeps exchange_failed when %d body is not JSON", async (status) => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status,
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

  // 交換 token 加逾時，逾時導回 exchange_failed
  // 預設逾時 75 秒：後端 OAuth 總預算 35 秒 + 存活探測上限
  // 10 秒 + token 交易約 21 秒 = 66 秒（一般情況），75 秒留餘裕
  it("redirects with exchange_failed when the token exchange times out", async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, "timeout");
    const fetchMock = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    global.fetch = fetchMock as never;

    const response = (await GET(makeRequest())) as unknown as {
      location: string;
      headers: Map<string, string>;
    };

    expect(timeoutSpy).toHaveBeenCalledWith(75_000);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(fetchMock.mock.calls[0][1].signal).toBeDefined();
    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
    expect(console.error).toHaveBeenCalledWith("[Auth Callback] Token exchange timed out");
  });

  // 設定共用密鑰時帶客戶端 IP 與 HMAC 簽章給後端限流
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

  // 逾時可用 AUTH_EXCHANGE_TIMEOUT_MS 設定，無效值退回 75 秒預設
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

// Twitch 回傳的 error / error_description 未驗證，不得偽造 log 行或夾帶 redirect 參數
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
    )) as unknown as { location: string; headers: Map<string, string> };

    expect(response.location).toBe("https://app.example/?authError=access_denied");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(console.error).toHaveBeenCalledWith(
      "[Auth Callback] Twitch Error: access_denied - The user denied"
    );
  });
});

// 拆分前特徵測試，鎖前置檢查順序、成功 cookie 全文、交換請求全文
describe("GET /auth/twitch/callback characterization (ABG)", () => {
  const env = process.env as Record<string, string | undefined>;
  const originalNodeEnv = env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    env.NODE_ENV = originalNodeEnv;
    jest.restoreAllMocks();
  });

  function makeCallbackRequest(
    params: Record<string, string>,
    cookieValue: string | null = "s1",
    headers: Record<string, string> = {}
  ) {
    const url = new URL("https://app.example/auth/twitch/callback");
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return {
      url: url.toString(),
      nextUrl: url,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      cookies: {
        get: (name: string) =>
          name === "twitch_auth_state" && cookieValue !== null ? { value: cookieValue } : undefined,
      },
    } as never;
  }

  type RedirectResponse = {
    location: string;
    headers: Map<string, string>;
    cookies: { set: jest.Mock; delete: jest.Mock };
  };

  it("redirects with no_code when code is missing, without calling upstream", async () => {
    global.fetch = jest.fn() as never;

    const response = (await GET(
      makeCallbackRequest({ state: "s1" })
    )) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=no_code");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(global.fetch).not.toHaveBeenCalled();
    expect(resolveBackendOrigin).not.toHaveBeenCalled();
    // redirect 只帶 URL 一個參數，鎖預設狀態碼不被改掉
    expect((NextResponse.redirect as jest.Mock).mock.calls[0]).toHaveLength(1);
  });

  it.each([
    ["missing state param", { code: "abc" }, "s1"],
    ["missing state cookie", { code: "abc", state: "s1" }, null],
    ["unequal state", { code: "abc", state: "other" }, "s1"],
    ["empty state and empty cookie", { code: "abc", state: "" }, ""],
  ])(
    "redirects with state_mismatch for %s, before backend resolution",
    async (_label, params, cookieValue) => {
      global.fetch = jest.fn() as never;

      const response = (await GET(
        makeCallbackRequest(params, cookieValue)
      )) as unknown as RedirectResponse;

      expect(response.location).toBe("https://app.example/?authError=state_mismatch");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
      expect(global.fetch).not.toHaveBeenCalled();
      expect(resolveBackendOrigin).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith("[Auth Callback] CSRF State Mismatch");
    }
  );

  it("handles Twitch error even when a valid code and state are present", async () => {
    global.fetch = jest.fn() as never;

    const response = (await GET(
      makeCallbackRequest({ error: "access_denied", code: "abc", state: "s1" })
    )) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=access_denied");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("redirects with server_config when backend URL is not configured", async () => {
    (resolveBackendOrigin as jest.Mock).mockReturnValueOnce(null);
    global.fetch = jest.fn() as never;

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=server_config");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("sets exact auth cookies and clears the state cookie on success", async () => {
    mockFetchResponse(200, { accessToken: "at", refreshToken: "rt" });

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/dashboard/viewer");
    expect(response.cookies.set.mock.calls).toEqual([
      [
        "auth_token",
        "at",
        { httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: 60 * 60 },
      ],
      [
        "refresh_token",
        "rt",
        { httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: 7 * 24 * 60 * 60 },
      ],
    ]);
    expect(response.cookies.delete).toHaveBeenCalledTimes(2);
    expect(response.cookies.delete).toHaveBeenCalledWith("twitch_auth_state");
    expect(response.cookies.delete).toHaveBeenCalledWith("twitch_auth_mode");
  });

  it("marks auth cookies secure in production", async () => {
    env.NODE_ENV = "production";
    mockFetchResponse(200, { accessToken: "at", refreshToken: "rt" });

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    for (const [, , options] of response.cookies.set.mock.calls) {
      expect(options.secure).toBe(true);
    }
  });

  it("posts the exact exchange request without client-IP headers by default", async () => {
    mockFetchResponse(200, { accessToken: "at", refreshToken: "rt" });

    await GET(makeRequest());

    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe("https://backend.example/auth/twitch/exchange");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(init.body)).toEqual({
      code: "abc",
      redirectUri: "https://app.example/auth/twitch/callback",
    });
  });

  it("logs the status and skips body parsing on generic exchange failure", async () => {
    const json = jest.fn().mockResolvedValue({ message: "boom" });
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, json }) as never;

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(json).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith("[Auth Callback] Token exchange failed", 500);
  });

  it("warns on INVALID_GRANT", async () => {
    mockFetchResponse(400, { code: "INVALID_GRANT" });

    await GET(makeRequest());

    expect(console.warn).toHaveBeenCalledWith(
      "[Auth Callback] Authorization code invalid or expired"
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it("redirects with server_error when the exchange fetch rejects", async () => {
    const failure = new Error("connection refused");
    global.fetch = jest.fn().mockRejectedValue(failure) as never;

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=server_error");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    // log 改標失敗階段，不再誤標建 redirect URL 失敗
    expect(console.error).toHaveBeenCalledWith(
      "[Auth Callback] Unexpected error during token exchange",
      { stage: "exchange_request" },
      failure
    );
  });

  it("redirects with exchange_failed when the exchange aborts", async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error("aborted"), { name: "AbortError" })) as never;

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
    expect(console.error).toHaveBeenCalledWith("[Auth Callback] Token exchange timed out");
  });

  it("redirects with server_error when the success body is not JSON", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockRejectedValue(new SyntaxError("not json")),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=server_error");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
  });

  it("redirects with exchange_failed when reading the success body times out", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest
        .fn()
        .mockRejectedValue(Object.assign(new Error("timed out"), { name: "TimeoutError" })),
    }) as never;

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=exchange_failed");
  });

  // 失敗分支建 redirect 時 throw，仍須落入 catch 的 server_error，
  // 拆 helper 後靠 await 保住這條路徑
  it("falls back to server_error when building the failure redirect throws", async () => {
    (NextResponse.redirect as jest.Mock).mockImplementationOnce(() => {
      throw new Error("redirect boom");
    });
    mockFetchResponse(500, {});

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=server_error");
    expect((NextResponse.redirect as jest.Mock).mock.calls).toHaveLength(2);
  });
});

// 殘餘五項（缺 token、失敗不清 state、log 誤標、env 未驗證）
describe("GET /auth/twitch/callback ABL residuals", () => {
  const originalTimeout = process.env.AUTH_EXCHANGE_TIMEOUT_MS;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    if (originalTimeout === undefined) {
      delete process.env.AUTH_EXCHANGE_TIMEOUT_MS;
    } else {
      process.env.AUTH_EXCHANGE_TIMEOUT_MS = originalTimeout;
    }
    jest.restoreAllMocks();
  });

  type RedirectResponse = {
    location: string;
    headers: Map<string, string>;
    cookies: { set: jest.Mock; delete: jest.Mock };
  };

  // 後端回 200 但缺 token，不可寫 undefined cookie 導 dashboard
  it.each([
    ["empty object", {}],
    ["only accessToken", { accessToken: "secret-at-value" }],
    ["only refreshToken", { refreshToken: "secret-rt-value" }],
    ["empty strings", { accessToken: "", refreshToken: "" }],
    ["non-string tokens", { accessToken: 123, refreshToken: null }],
    ["null body", null],
  ])("redirects with server_error and sets no auth cookies for %s", async (_label, body) => {
    mockFetchResponse(200, body);

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=server_error");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(response.cookies.set).not.toHaveBeenCalled();
    expect(response.cookies.delete).toHaveBeenCalledWith("twitch_auth_state");
    expect(response.cookies.delete).toHaveBeenCalledWith("twitch_auth_mode");
    const logged = JSON.stringify((console.error as jest.Mock).mock.calls);
    expect(logged).toContain("missing tokens");
    expect(logged).not.toContain("secret-at-value");
    expect(logged).not.toContain("secret-rt-value");
  });

  // 交換階段失敗也要清 state cookie，同一 state 不可重用
  it.each([
    ["generic exchange failure", () => mockFetchResponse(500, {})],
    ["invalid grant", () => mockFetchResponse(400, { code: "INVALID_GRANT" })],
    ["account state changed", () => mockFetchResponse(409, { code: "ACCOUNT_STATE_CHANGED" })],
    [
      "exchange timeout",
      () =>
        (global.fetch = jest
          .fn()
          .mockRejectedValue(
            Object.assign(new Error("timed out"), { name: "TimeoutError" })
          ) as never),
    ],
    [
      "fetch reject",
      () => (global.fetch = jest.fn().mockRejectedValue(new Error("refused")) as never),
    ],
    [
      "server config",
      () => {
        (resolveBackendOrigin as jest.Mock).mockReturnValueOnce(null);
        global.fetch = jest.fn() as never;
      },
    ],
  ])("clears the state cookie on %s", async (_label, setup) => {
    setup();

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.cookies.delete).toHaveBeenCalledTimes(2);
    expect(response.cookies.delete).toHaveBeenCalledWith("twitch_auth_state");
    expect(response.cookies.delete).toHaveBeenCalledWith("twitch_auth_mode");
    expect(response.cookies.set).not.toHaveBeenCalled();
  });

  // 連不上後端的 log 不可誤標為建 redirect URL 失敗，須標失敗階段
  it("logs the failing stage when the exchange fetch rejects", async () => {
    const failure = new Error("connection refused");
    global.fetch = jest.fn().mockRejectedValue(failure) as never;

    const response = (await GET(makeRequest())) as unknown as RedirectResponse;

    expect(response.location).toBe("https://app.example/?authError=server_error");
    expect(console.error).toHaveBeenCalledWith(
      "[Auth Callback] Unexpected error during token exchange",
      { stage: "exchange_request" },
      failure
    );
  });

  it("logs the parse stage when the success body is not JSON", async () => {
    const failure = new SyntaxError("not json");
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockRejectedValue(failure),
    }) as never;

    await GET(makeRequest());

    expect(console.error).toHaveBeenCalledWith(
      "[Auth Callback] Unexpected error during token exchange",
      { stage: "parse_exchange_response" },
      failure
    );
  });

  // AUTH_EXCHANGE_TIMEOUT_MS 須為合理範圍整數，非法退回預設並 warn
  it.each([
    ["1.5", 75_000, true],
    ["1500.5", 75_000, true],
    ["999", 75_000, true],
    ["1000", 1_000, false],
    ["300000", 300_000, false],
    ["300001", 75_000, true],
    ["2147483648", 75_000, true],
    ["abc", 75_000, true],
    ["", 75_000, false],
    ["   ", 75_000, false],
  ])("AUTH_EXCHANGE_TIMEOUT_MS=%s uses %d ms (warn=%s)", async (value, expected, warns) => {
    process.env.AUTH_EXCHANGE_TIMEOUT_MS = value;
    const timeoutSpy = jest.spyOn(AbortSignal, "timeout");
    mockFetchResponse(500, {});

    await GET(makeRequest());

    expect(timeoutSpy).toHaveBeenCalledWith(expected);
    if (warns) {
      expect(console.warn).toHaveBeenCalledWith(
        "[Auth Callback] Invalid AUTH_EXCHANGE_TIMEOUT_MS, using default 75000ms"
      );
    } else {
      expect(console.warn).not.toHaveBeenCalledWith(
        "[Auth Callback] Invalid AUTH_EXCHANGE_TIMEOUT_MS, using default 75000ms"
      );
    }
  });

  it("does not warn when AUTH_EXCHANGE_TIMEOUT_MS is unset", async () => {
    delete process.env.AUTH_EXCHANGE_TIMEOUT_MS;
    mockFetchResponse(500, {});

    await GET(makeRequest());

    expect(console.warn).not.toHaveBeenCalled();
  });
});

// state 相符才清 cookie，mismatch 不清（避免弄死另一分頁登入）
describe("GET /auth/twitch/callback ABL state clearing scope", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    global.fetch = jest.fn() as never;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeScopedRequest(params: Record<string, string>, cookieValue: string | null) {
    const url = new URL("https://app.example/auth/twitch/callback");
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return {
      url: url.toString(),
      nextUrl: url,
      headers: { get: () => null },
      cookies: {
        get: (name: string) =>
          name === "twitch_auth_state" && cookieValue !== null ? { value: cookieValue } : undefined,
      },
    } as never;
  }

  type RedirectResponse = {
    location: string;
    cookies: { set: jest.Mock; delete: jest.Mock };
  };

  it.each([
    ["Twitch error with matching state", { error: "access_denied", state: "s1" }, "s1", true],
    ["Twitch error with mismatched state", { error: "access_denied", state: "other" }, "s1", false],
    ["Twitch error without state", { error: "access_denied" }, "s1", false],
    ["no_code with matching state", { state: "s1" }, "s1", true],
    ["no_code with mismatched state", { state: "other" }, "s1", false],
    ["state_mismatch", { code: "abc", state: "other" }, "s1", false],
    ["state_mismatch without cookie", { code: "abc", state: "s1" }, null, false],
  ])("%s clears state cookie: %s", async (_label, params, cookieValue, clears) => {
    const response = (await GET(
      makeScopedRequest(params, cookieValue)
    )) as unknown as RedirectResponse;

    if (clears) {
      expect(response.cookies.delete).toHaveBeenCalledTimes(2);
      expect(response.cookies.delete).toHaveBeenCalledWith("twitch_auth_state");
      expect(response.cookies.delete).toHaveBeenCalledWith("twitch_auth_mode");
    } else {
      expect(response.cookies.delete).not.toHaveBeenCalled();
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
