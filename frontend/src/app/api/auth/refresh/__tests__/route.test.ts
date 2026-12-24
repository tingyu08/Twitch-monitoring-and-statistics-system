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

import { POST } from "../route";

const SECRET_REFRESH = "secret-refresh-token";

function makeRequest() {
  return {
    cookies: {
      get: (name: string) => (name === "refresh_token" ? { value: SECRET_REFRESH } : undefined),
    },
  } as never;
}

describe("POST /api/auth/refresh proxy logging", () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("logs the upstream failure message without the refresh cookie", async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error("fetch failed")) as never;

    const response = (await POST(makeRequest())) as unknown as { status: number };

    expect(response.status).toBe(502);
    expect(errorSpy).toHaveBeenCalledWith("[Auth Refresh] Upstream request failed", {
      message: "fetch failed",
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRET_REFRESH);
  });

  it("does not log when the refresh token cookie is missing", async () => {
    const request = { cookies: { get: () => undefined } } as never;

    const response = (await POST(request)) as unknown as { status: number };

    expect(response.status).toBe(401);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
