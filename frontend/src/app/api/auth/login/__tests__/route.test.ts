// 缺 Twitch client ID 時要留 server log，並以首頁讀得到的 authError 參數導回。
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

function makeRequest(headers: Record<string, string> = {}, query = "") {
  const url = new URL(`https://app.example/api/auth/login${query}`);
  return { url: url.toString(), nextUrl: url, headers: new Headers(headers) } as never;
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
    // 成功導向也須帶 no-store（字面量鎖 wire 值）
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    expect(console.error).not.toHaveBeenCalled();
  });

  // 跨站頂層導航觸發的 GET 不可清 auth cookie（登出 CSRF）；
  // 自本站點擊登入才清。
  it("does not clear auth cookies on cross-site navigation", async () => {
    process.env.TWITCH_CLIENT_ID = "cid";
    const response = (await GET(makeRequest({ "sec-fetch-site": "cross-site" }))) as unknown as {
      cookies: { set: jest.Mock };
    };
    const cleared = response.cookies.set.mock.calls.map(([name]) => name);
    expect(cleared).toContain("twitch_auth_state");
    expect(cleared).not.toContain("auth_token");
    expect(cleared).not.toContain("refresh_token");
  });

  it("default login requests viewer scope only; streamer mode adds streamer scopes", async () => {
    process.env.TWITCH_CLIENT_ID = "cid";
    const viewer = (await GET(makeRequest({ "sec-fetch-site": "same-origin" }))) as unknown as {
      location: string;
    };
    expect(new URL(viewer.location).searchParams.get("scope")).toBe("user:read:follows");

    const streamer = (await GET(
      makeRequest({ "sec-fetch-site": "same-origin" }, "?mode=streamer")
    )) as unknown as { location: string; cookies: { set: jest.Mock } };
    const scope = new URL(streamer.location).searchParams.get("scope") ?? "";
    expect(scope).toContain("channel:read:subscriptions");
    expect(scope).not.toContain("chat:read");
    // 升級授權不清 auth cookie，取消授權原 session 還在
    const cleared = streamer.cookies.set.mock.calls.map(([name]) => name);
    expect(cleared).not.toContain("auth_token");
  });

  it("cross-site navigation cannot request elevated mode", async () => {
    process.env.TWITCH_CLIENT_ID = "cid";
    const response = (await GET(
      makeRequest({ "sec-fetch-site": "cross-site" }, "?mode=bot")
    )) as unknown as { location: string };
    expect(new URL(response.location).searchParams.get("scope")).toBe("user:read:follows");
  });

  it("clears auth cookies on same-origin navigation", async () => {
    process.env.TWITCH_CLIENT_ID = "cid";
    const response = (await GET(makeRequest({ "sec-fetch-site": "same-origin" }))) as unknown as {
      cookies: { set: jest.Mock };
    };
    const cleared = response.cookies.set.mock.calls.map(([name]) => name);
    expect(cleared).toContain("auth_token");
    expect(cleared).toContain("refresh_token");
  });

  // 重新授權的提示寫明不會登出：清掉 cookie 的話，取消授權就被登出
  it("keeps auth cookies on viewer re-authorization and still requests viewer scope", async () => {
    process.env.TWITCH_CLIENT_ID = "cid";
    const response = (await GET(
      makeRequest({ "sec-fetch-site": "same-origin" }, "?reauth=1")
    )) as unknown as { location: string; cookies: { set: jest.Mock } };
    const cookies = response.cookies.set.mock.calls.map(([name]) => name);
    expect(cookies).toContain("twitch_auth_state");
    expect(cookies).not.toContain("auth_token");
    expect(cookies).not.toContain("refresh_token");
    expect(new URL(response.location).searchParams.get("scope")).toBe("user:read:follows");
  });
});
