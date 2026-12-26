// 第 6 輪審查 BX：上游失敗要留 server log，但不能記 cookie/body。
jest.mock("next/server", () => {
  class MockNextResponse {
    body: unknown;
    status: number;
    headers: {
      values: Record<string, string>;
      set: (name: string, value: string) => void;
      append: (name: string, value: string) => void;
    };

    constructor(body?: unknown, init?: { status?: number; headers?: Record<string, string> }) {
      this.body = body;
      this.status = init?.status ?? 200;
      const values: Record<string, string> = { ...init?.headers };
      this.headers = {
        values,
        set: (name, value) => {
          values[name] = value;
        },
        append: (name, value) => {
          values[name] = value;
        },
      };
    }

    static json = jest.fn(
      (body: unknown, init?: { status?: number; headers?: Record<string, string> }) => ({
        body,
        status: init?.status ?? 200,
        headers: init?.headers,
      })
    );
  }
  return { NextResponse: MockNextResponse };
});

jest.mock("@/lib/server/backend-url", () => ({
  resolveBackendOrigin: jest.fn(() => "https://backend.example"),
}));

import { POST } from "../route";
import { resolveBackendOrigin } from "@/lib/server/backend-url";

const SECRET_REFRESH = "secret-refresh-token";

function makeRequest(headers: Record<string, string> = {}) {
  return {
    nextUrl: new URL("https://app.example/api/auth/refresh"),
    headers: new Headers(headers),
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

    const response = (await POST(makeRequest())) as unknown as {
      status: number;
      body: unknown;
    };

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ error: "Failed to refresh token", code: "BAD_GATEWAY" });
    expect(errorSpy).toHaveBeenCalledWith("[Auth Refresh] Upstream request failed", {
      message: "fetch failed",
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRET_REFRESH);
  });

  it("does not log when the refresh token cookie is missing", async () => {
    const request = {
      nextUrl: new URL("https://app.example/api/auth/refresh"),
      headers: new Headers(),
      cookies: { get: () => undefined },
    } as never;

    const response = (await POST(request)) as unknown as { status: number; body: unknown };

    expect(response.status).toBe(401);
    // XI：與後端同端點同訊息的 code 一致
    expect(response.body).toEqual({
      error: "Missing refresh token",
      code: "AUTH_REFRESH_TOKEN_MISSING",
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // YC：轉送上游回應須帶 no-store（字面量鎖 wire 值）
  it("forwards upstream response with no-store Cache-Control", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      status: 200,
      text: jest.fn().mockResolvedValue("{}"),
      headers: {
        get: (name: string) => (name === "content-type" ? "application/json" : null),
        getSetCookie: () => [],
      },
    }) as never;

    const response = (await POST(makeRequest())) as unknown as {
      status: number;
      headers: { values: Record<string, string> };
    };

    expect(response.status).toBe(200);
    expect(response.headers.values["Cache-Control"]).toBe("private, no-store, max-age=0");
  });

  it("returns 502 with BAD_GATEWAY when backend URL is not configured", async () => {
    (resolveBackendOrigin as jest.Mock).mockReturnValueOnce(null);

    const response = (await POST(makeRequest())) as unknown as {
      status: number;
      body: unknown;
    };

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: "Backend URL is not configured",
      code: "BAD_GATEWAY",
    });
  });
});
