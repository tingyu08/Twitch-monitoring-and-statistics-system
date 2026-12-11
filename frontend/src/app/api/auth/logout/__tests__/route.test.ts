jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown, init?: { status?: number; headers?: Record<string, string> }) => ({
      body,
      status: init?.status ?? 200,
      headers: init?.headers,
      cookies: { set: jest.fn() },
    })),
  },
}));

jest.mock("@/lib/server/backend-url", () => ({
  resolveBackendOrigin: jest.fn(() => "https://backend.example"),
}));

import { POST } from "../route";

function makeRequest() {
  return {
    cookies: {
      get: (name: string) => ({ value: name === "auth_token" ? "access" : "refresh" }),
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
      cookies: { set: jest.Mock };
    };

    expect(response.status).toBe(502);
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
});
