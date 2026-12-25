// 第 6 輪審查 DB：缺 Twitch client ID 時要留 server log，並以首頁讀得到的 authError 參數導回。
jest.mock("next/server", () => ({
  NextResponse: {
    redirect: jest.fn((url: URL | string) => ({
      location: url.toString(),
      headers: new Map<string, string>(),
      cookies: { set: jest.fn() },
    })),
  },
}));

import { GET } from "../route";

function makeRequest() {
  const url = new URL("https://app.example/api/auth/login");
  return { url: url.toString(), nextUrl: url } as never;
}

describe("GET /api/auth/login", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it("logs and redirects with authError=server_config when the client ID is missing", async () => {
    delete process.env.TWITCH_CLIENT_ID;
    delete process.env.NEXT_PUBLIC_TWITCH_CLIENT_ID;

    const response = (await GET(makeRequest())) as unknown as {
      location: string;
      headers: Map<string, string>;
    };

    expect(response.location).toBe("https://app.example/?authError=server_config");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(console.error).toHaveBeenCalledWith("[Auth Login] TWITCH_CLIENT_ID is not configured");
  });

  it("redirects to Twitch authorize when the client ID is configured", async () => {
    process.env.TWITCH_CLIENT_ID = "cid";

    const response = (await GET(makeRequest())) as unknown as {
      location: string;
      headers: Map<string, string>;
    };

    const location = new URL(response.location);
    expect(location.origin + location.pathname).toBe("https://id.twitch.tv/oauth2/authorize");
    expect(location.searchParams.get("client_id")).toBe("cid");
    // YC：成功導向也須帶 no-store（字面量鎖 wire 值）
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(console.error).not.toHaveBeenCalled();
  });
});
