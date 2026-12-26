jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn(
      (body: unknown, init?: { status?: number; headers?: Record<string, string> }) => ({
        body,
        status: init?.status ?? 200,
        headers: init?.headers,
        cookies: { set: jest.fn() },
      })
    ),
  },
}));

jest.mock("@/lib/server/backend-url", () => ({
  resolveBackendOrigin: jest.fn(() => "https://backend.example"),
}));

import { POST } from "../route";

function makeRequest(headers: Record<string, string> = {}, withCookies = true) {
  return {
    nextUrl: new URL("https://app.example/api/auth/logout"),
    headers: new Headers(headers),
    cookies: {
      get: (name: string) =>
        withCookies ? { value: name === "auth_token" ? "access" : "refresh" } : undefined,
    },
  } as never;
}

describe("POST /api/auth/logout proxy", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("clears both cookies when backend logout succeeds", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 }) as never;

    const response = (await POST(makeRequest())) as unknown as {
      status: number;
      cookies: { set: jest.Mock };
    };

    expect(response.status).toBe(200);
    expect((response as unknown as { body: unknown }).body).toEqual({
      message: "Logged out successfully",
    });
    expect(response.cookies.set).toHaveBeenCalledWith(
      "auth_token",
      "",
      expect.objectContaining({ expires: new Date(0) })
    );
    expect(response.cookies.set).toHaveBeenCalledWith(
      "refresh_token",
      "",
      expect.objectContaining({ expires: new Date(0) })
    );
  });

  it("treats backend 401 as already revoked and clears both cookies", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 401 }) as never;

    const response = (await POST(makeRequest())) as unknown as {
      status: number;
      cookies: { set: jest.Mock };
    };

    expect(response.status).toBe(200);
    expect(response.cookies.set).toHaveBeenCalledTimes(2);
  });

  it("returns 502 and keeps refresh cookie when backend fails", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 }) as never;

    const response = (await POST(makeRequest())) as unknown as {
      status: number;
      body: unknown;
      cookies: { set: jest.Mock };
    };

    expect(response.status).toBe(502);
    // XI：502 統一 { error, code }，不再只回 message
    expect(response.body).toEqual({
      error: "Backend logout failed; will retry",
      code: "BAD_GATEWAY",
    });
    expect(response.cookies.set).toHaveBeenCalledTimes(1);
    expect(response.cookies.set).toHaveBeenCalledWith(
      "auth_token",
      "",
      expect.objectContaining({ expires: new Date(0) })
    );
    expect(response.cookies.set).not.toHaveBeenCalledWith(
      "refresh_token",
      expect.anything(),
      expect.anything()
    );
  });

  it("returns 502 and keeps refresh cookie on network failure", async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error("down")) as never;

    const response = (await POST(makeRequest())) as unknown as {
      status: number;
      cookies: { set: jest.Mock };
    };

    expect(response.status).toBe(502);
    expect(response.cookies.set).toHaveBeenCalledTimes(1);
  });

  // 第 6 輪審查 DA：登出時請瀏覽器清掉本站 HTTP 快取（只清 cache，不清 storage）
  it.each([
    ["backend success", { ok: true, status: 200 }],
    ["backend 401 (already revoked)", { ok: false, status: 401 }],
  ])("sends Clear-Site-Data cache on %s", async (_label, backendResponse) => {
    global.fetch = jest.fn().mockResolvedValue(backendResponse) as never;

    const response = (await POST(makeRequest())) as unknown as {
      headers: Record<string, string>;
    };

    expect(response.headers["Clear-Site-Data"]).toBe('"cache"');
    expect(response.headers["Cache-Control"]).toBe("private, no-store, max-age=0");
  });

  // 第 6 輪審查 DD：502（後端故障/逾時）不送 Clear-Site-Data，避免 logout_pending
  // 重試期間每次載入頁面都清空整站快取
  it.each([
    ["backend 5xx", () => jest.fn().mockResolvedValue({ ok: false, status: 500 })],
    ["network failure", () => jest.fn().mockRejectedValue(new Error("down"))],
  ])("does not send Clear-Site-Data on %s", async (_label, makeFetch) => {
    global.fetch = makeFetch() as never;

    const response = (await POST(makeRequest())) as unknown as {
      status: number;
      headers: Record<string, string>;
    };

    expect(response.status).toBe(502);
    expect(response.headers["Clear-Site-Data"]).toBeUndefined();
    expect(response.headers["Cache-Control"]).toBe("private, no-store, max-age=0");
  });
});

describe("POST /api/auth/logout CSRF (AEL #36)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it("rejects cross-site POST without cookies and sets no cookie", async () => {
    global.fetch = jest.fn() as never;
    const response = (await POST(
      makeRequest({ origin: "https://evil.example" }, false)
    )) as unknown as { status: number; body: unknown; cookies: { set: jest.Mock } };
    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      error: "Cross-origin request rejected",
      code: "CSRF_ORIGIN_REJECTED",
    });
    expect(response.cookies.set).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("allows same-origin POST", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 }) as never;
    const response = (await POST(makeRequest({ origin: "https://app.example" }))) as unknown as {
      status: number;
    };
    expect(response.status).toBe(200);
  });
});
