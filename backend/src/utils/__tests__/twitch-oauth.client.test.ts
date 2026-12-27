import axios from "axios";
import {
  parseStoredScopes,
  parseTwitchLoginMode,
  shouldKeepExistingToken,
  twitchScopesForMode,
  TwitchOAuthClient,
  exchangeCodeForToken,
  fetchTwitchUser,
} from "../twitch-oauth.client";
import { logger } from "../logger";

jest.mock("axios");
jest.mock("../logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe("TwitchOAuthClient", () => {
  let client: TwitchOAuthClient;

  beforeEach(() => {
    client = new TwitchOAuthClient();
    jest.clearAllMocks();
    // Default mock for axios.isAxiosError
    (axios.isAxiosError as unknown as jest.Mock).mockImplementation(
      (payload) => payload?.isAxiosError === true
    );
  });

  describe("getOAuthUrl", () => {
    it("should return correct URL with default scopes", () => {
      const url = client.getOAuthUrl("state123");
      expect(url).toContain("client_id=");
      expect(url).toContain("redirect_uri=");
      expect(url).toContain("state=state123");
      // 預設 viewer 最小權限：只有 user:read:follows
      expect(url).toContain("scope=user%3Aread%3Afollows");
      expect(url).not.toContain("channel%3Aread%3Asubscriptions");
      expect(url).not.toContain("chat%3Aread");
    });

    it("should support custom scopes and redirect URI", () => {
      const url = client.getOAuthUrl("s", {
        redirectUri: "http://test",
        scopes: ["chat:read"],
      });
      expect(url).toContain("redirect_uri=http%3A%2F%2Ftest");
      expect(url).toContain("scope=chat%3Aread");
    });
  });

  describe("getAccessToken", () => {
    it("should call twitch token endpoint", async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: "at", refresh_token: "rt", expires_in: 3600 },
      });

      const res = await client.getAccessToken("code123");
      expect(res.access_token).toBe("at");
      // secret/code 走 form body，不進 URL query
      const [url, body, config] = mockedAxios.post.mock.calls[0] as unknown as [
        string,
        URLSearchParams,
        { params?: unknown; headers?: Record<string, string> },
      ];
      expect(url).toBe("https://id.twitch.tv/oauth2/token");
      expect(body).toBeInstanceOf(URLSearchParams);
      expect(body.get("code")).toBe("code123");
      expect(body.get("grant_type")).toBe("authorization_code");
      expect(body.has("client_secret")).toBe(true);
      expect(config.params).toBeUndefined();
      expect(config.headers?.["Content-Type"]).toBe("application/x-www-form-urlencoded");
    });

    it("should throw error on failure", async () => {
      mockedAxios.post.mockRejectedValueOnce(new Error("Failed"));
      await expect(client.getAccessToken("c")).rejects.toThrow();
    });

    // 授權碼只能用一次，逾時不重試（可能已被 Twitch 處理）
    it("should not retry authorization code exchange on timeout", async () => {
      mockedAxios.post.mockRejectedValueOnce({
        isAxiosError: true,
        code: "ECONNABORTED",
        message: "timeout of 10000ms exceeded",
      });

      await expect(client.getAccessToken("code-retry")).rejects.toBeDefined();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it("should retry authorization code exchange on pre-send DNS error", async () => {
      mockedAxios.post
        .mockRejectedValueOnce({ isAxiosError: true, code: "ENOTFOUND", message: "dns" })
        .mockResolvedValueOnce({
          data: { access_token: "at2", refresh_token: "rt2", expires_in: 3600 },
        });

      const res = await client.getAccessToken("code-dns");
      expect(res.access_token).toBe("at2");
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });

    it("should not retry on 400 response", async () => {
      mockedAxios.post.mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 400 },
      });

      await expect(client.getAccessToken("bad-code")).rejects.toBeDefined();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it("should not retry authorization code exchange on 429", async () => {
      mockedAxios.post.mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 429 },
      });

      await expect(client.getAccessToken("retry429")).rejects.toBeDefined();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe("getUserInfo", () => {
    // token 沒有 user:read:email 時 /helix/users 不回 email，
    // 但 id/login/display_name/profile_image_url 照常回傳，登入流程只需這些。
    it("should fetch user info from twitch", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        data: {
          data: [
            {
              id: "123",
              login: "test",
              display_name: "Test",
              profile_image_url: "https://cdn.example.com/a.png",
            },
          ],
        },
      });

      const user = await client.getUserInfo("token");
      expect(user).toEqual({
        id: "123",
        login: "test",
        display_name: "Test",
        profile_image_url: "https://cdn.example.com/a.png",
      });
      expect(mockedAxios.get).toHaveBeenCalledWith(
        expect.stringContaining("/users"),
        expect.any(Object)
      );
    });

    // deadline 剩餘小於設定 timeout 時，每 attempt 的
    // axios timeout 以剩餘為準（設定 0 不限時也不例外，見實作註解）
    it("caps attempt timeout by login deadline remaining (AEY #69)", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        data: { data: [{ id: "1", login: "u", display_name: "U" }] },
      });
      await client.getUserInfo("t", { deadlineAt: Date.now() + 5_000 });
      const config = mockedAxios.get.mock.calls[0]![1] as { timeout: number };
      expect(config.timeout).toBeGreaterThan(0);
      expect(config.timeout).toBeLessThanOrEqual(5_000);
    });

    it("does not call Twitch when deadline already passed (AEY #69)", async () => {
      await expect(client.getUserInfo("t", { deadlineAt: Date.now() - 1 })).rejects.toThrow(
        /deadline/
      );
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    // 空 data 改明確 throw（舊寫法回 undefined 卻宣告
    // TwitchUser，呼叫端下一行 TypeError）。
    it("should throw if no user data", async () => {
      mockedAxios.get.mockResolvedValueOnce({ data: { data: [] } });
      await expect(client.getUserInfo("t")).rejects.toThrow(/no user/);
    });
  });

  describe("refreshAccessToken", () => {
    it("refreshes token successfully", async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: "new-at", refresh_token: "new-rt", expires_in: 3600 },
      });

      const res = await client.refreshAccessToken("refresh-token");
      expect(res.access_token).toBe("new-at");
      // secret/refresh_token 走 form body，不進 URL query
      const [url, body, config] = mockedAxios.post.mock.calls[0] as unknown as [
        string,
        URLSearchParams,
        { params?: unknown },
      ];
      expect(url).not.toContain("?");
      expect(body.get("refresh_token")).toBe("refresh-token");
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.has("client_secret")).toBe(true);
      expect(config.params).toBeUndefined();
    });

    it("maps 400/401 errors to re-authenticate message", async () => {
      mockedAxios.post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 400 } });

      await expect(client.refreshAccessToken("bad-refresh")).rejects.toThrow(
        "Refresh token is invalid or expired. User needs to re-authenticate."
      );
    });

    it("maps 401 refresh errors to re-authenticate message", async () => {
      mockedAxios.post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 401 } });

      await expect(client.refreshAccessToken("bad-refresh")).rejects.toThrow(
        "Refresh token is invalid or expired. User needs to re-authenticate."
      );
    });

    it("maps other axios errors to generic refresh failure", async () => {
      // 500 會重試，三次都排滿才算真的走到 generic（舊版只排一次，
      // 重試拿到 undefined 靠 TypeError 落到 generic，是假綠）
      mockedAxios.post
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } })
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } })
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } });

      await expect(client.refreshAccessToken("refresh")).rejects.toThrow(
        "Failed to refresh access token"
      );
      expect(mockedAxios.post).toHaveBeenCalledTimes(3);
    });

    // 歧義嘗試（逾時/5xx，Twitch 可能已處理並輪替、
    // 回應遺失）之後重試拿到的 400/401 不是 refresh 失效的證據——
    // 可能是自己第一次請求輪替掉的。降為暫時失敗不標 INVALID，
    // 下個週期單純 400 才收斂標記。重試本身保留：沿用/未處理/
    // 有寬限期時當場救回。
    it("does not treat 400 after a timeout as invalid refresh (ABS)", async () => {
      mockedAxios.post
        .mockRejectedValueOnce({
          isAxiosError: true,
          code: "ECONNABORTED",
          message: "timeout of 20000ms exceeded",
        })
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 400 } });

      await expect(client.refreshAccessToken("refresh-ambiguous")).rejects.toThrow(
        "Failed to refresh access token"
      );
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
      // warn 只帶首次歧義錯誤的 code，不帶 token
      expect(logger.warn).toHaveBeenCalledWith(
        "Twitch OAuth",
        expect.stringContaining("ECONNABORTED")
      );
      expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).not.toContain(
        "refresh-ambiguous"
      );
    });

    it("does not treat 401 after a 500 as invalid refresh (ABS)", async () => {
      mockedAxios.post
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } })
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 401 } });

      await expect(client.refreshAccessToken("refresh")).rejects.toThrow(
        "Failed to refresh access token"
      );
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith("Twitch OAuth", expect.stringContaining("500"));
    });

    it("still recovers when a retry after 500 succeeds (ABS)", async () => {
      mockedAxios.post
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } })
        .mockResolvedValueOnce({
          data: { access_token: "at-after-500", refresh_token: "rt2", expires_in: 3600 },
        });

      const res = await client.refreshAccessToken("refresh");
      expect(res.access_token).toBe("at-after-500");
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });

    // 送出前錯誤（DNS）與 429（明確被拒）保證 Twitch 未處理，
    // 之後的 400 是真失效證據，照標 INVALID。
    it("treats 400 after a pre-send DNS error as invalid refresh (ABS)", async () => {
      mockedAxios.post
        .mockRejectedValueOnce({ isAxiosError: true, code: "ENOTFOUND", message: "dns" })
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 400 } });

      await expect(client.refreshAccessToken("bad-refresh")).rejects.toThrow(
        "Refresh token is invalid or expired. User needs to re-authenticate."
      );
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });

    it("treats 400 after a 429 as invalid refresh (ABS)", async () => {
      mockedAxios.post
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 429 } })
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 400 } });

      await expect(client.refreshAccessToken("bad-refresh")).rejects.toThrow(
        "Refresh token is invalid or expired. User needs to re-authenticate."
      );
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });

    // ECONNREFUSED 發生在 connect 階段、保證未送達，是最安全的
    // 重試對象，補進可重試清單（isPreSendOAuthError 本就含它）。
    it("retries refresh on ECONNREFUSED (ABS)", async () => {
      mockedAxios.post
        .mockRejectedValueOnce({ isAxiosError: true, code: "ECONNREFUSED", message: "refused" })
        .mockResolvedValueOnce({
          data: { access_token: "at-after-refused", refresh_token: "rt2", expires_in: 3600 },
        });

      const res = await client.refreshAccessToken("refresh");
      expect(res.access_token).toBe("at-after-refused");
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });
  });
});

describe("TwitchOAuthClient Exported Functions", () => {
  it("should export exchangeCodeForToken wrapper", async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: {
        access_token: "at_wrap",
        refresh_token: "rt_wrap",
        expires_in: 3600,
      },
    });

    const res = await exchangeCodeForToken("code");
    expect(res.access_token).toBe("at_wrap");
  });

  it("should export fetchTwitchUser wrapper", async () => {
    mockedAxios.get.mockResolvedValueOnce({
      data: { data: [{ id: "wrap_u", login: "wrap", display_name: "Wrap" }] },
    });

    const user = await fetchTwitchUser("at");
    expect(user.id).toBe("wrap_u");
  });
  describe("validateAccessToken", () => {
    const client = new TwitchOAuthClient();

    it("returns valid with user id and scopes on 200", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        status: 200,
        data: {
          client_id: "test_client_id",
          user_id: "tu-1",
          scopes: ["user:read:follows", "bits:read"],
          expires_in: 3600,
        },
      });

      const result = await client.validateAccessToken("access-plain", 5000);

      expect(result).toEqual({
        outcome: "valid",
        userId: "tu-1",
        scopes: ["user:read:follows", "bits:read"],
      });
      expect(mockedAxios.get).toHaveBeenCalledWith(
        "https://id.twitch.tv/oauth2/validate",
        expect.objectContaining({
          headers: { Authorization: "OAuth access-plain" },
          timeout: 5000,
        })
      );
    });

    it("returns invalid when the token belongs to another client", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        status: 200,
        data: { client_id: "other_client", user_id: "tu-1", scopes: [] },
      });
      await expect(client.validateAccessToken("a", 1000)).resolves.toEqual({
        outcome: "invalid",
      });
    });

    it("returns invalid on 401 and transient on 429/500/network", async () => {
      mockedAxios.get.mockResolvedValueOnce({ status: 401, data: {} });
      await expect(client.validateAccessToken("a", 1000)).resolves.toEqual({
        outcome: "invalid",
      });
      mockedAxios.get.mockResolvedValueOnce({ status: 429, data: {} });
      await expect(client.validateAccessToken("a", 1000)).resolves.toEqual({
        outcome: "transient",
      });
      mockedAxios.get.mockResolvedValueOnce({ status: 500, data: {} });
      await expect(client.validateAccessToken("a", 1000)).resolves.toEqual({
        outcome: "transient",
      });
      mockedAxios.get.mockRejectedValueOnce(new Error("network down"));
      await expect(client.validateAccessToken("a", 1000)).resolves.toEqual({
        outcome: "transient",
      });
    });

    it("keeps valid outcome when response fields are malformed", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        status: 200,
        data: { client_id: 42, user_id: null, scopes: "nope" },
      });
      await expect(client.validateAccessToken("a", 1000)).resolves.toEqual({
        outcome: "valid",
        userId: null,
        scopes: null,
      });
    });
  });

  describe("scope mode helpers", () => {
    it("mode scopes: viewer minimal, streamer adds, bot adds chat:read only", () => {
      expect(twitchScopesForMode("viewer")).toEqual(["user:read:follows"]);
      expect(twitchScopesForMode("streamer")).toEqual([
        "user:read:follows",
        "channel:read:subscriptions",
        "channel:manage:broadcast",
        "bits:read",
      ]);
      expect(twitchScopesForMode("bot")).toContain("chat:read");
      expect(twitchScopesForMode("bot")).not.toContain("chat:edit");
      expect(parseTwitchLoginMode("streamer")).toBe("streamer");
      expect(parseTwitchLoginMode("evil")).toBe("viewer");
      expect(parseTwitchLoginMode(undefined)).toBe("viewer");
    });

    it("parseStoredScopes: bad JSON is unknown (null), not empty", () => {
      expect(parseStoredScopes('["chat:read"]')).toEqual(["chat:read"]);
      expect(parseStoredScopes("not json")).toBeNull();
      expect(parseStoredScopes(null)).toBeNull();
      expect(parseStoredScopes('{"a":1}')).toBeNull();
    });

    it("shouldKeepExistingToken: no downgrade, legacy chat:edit cleans, bot pinned", () => {
      const streamer = twitchScopesForMode("streamer");
      const viewer = twitchScopesForMode("viewer");
      expect(
        shouldKeepExistingToken({ existingScopes: streamer, newScopes: viewer, isPinnedBot: false })
      ).toBe(true);
      expect(
        shouldKeepExistingToken({ existingScopes: viewer, newScopes: streamer, isPinnedBot: false })
      ).toBe(false);
      expect(
        shouldKeepExistingToken({
          existingScopes: [...streamer, "chat:read", "chat:edit"],
          newScopes: viewer,
          isPinnedBot: false,
        })
      ).toBe(false);
      expect(
        shouldKeepExistingToken({
          existingScopes: [...streamer, "chat:read", "chat:edit"],
          newScopes: streamer,
          isPinnedBot: true,
        })
      ).toBe(true);
      expect(
        shouldKeepExistingToken({ existingScopes: null, newScopes: viewer, isPinnedBot: false })
      ).toBe(false);
    });
  });
});
