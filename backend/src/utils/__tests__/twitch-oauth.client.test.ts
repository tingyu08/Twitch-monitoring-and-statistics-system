import axios from "axios";
import { TwitchOAuthClient, exchangeCodeForToken, fetchTwitchUser } from "../twitch-oauth.client";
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
      // 第 6 輪審查 CR：預設 scope 不再含 user:read:email
      expect(url).toContain("scope=channel%3Aread%3Asubscriptions");
      expect(url).not.toContain("user%3Aread%3Aemail");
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
      // AEL #34：secret/code 走 form body，不進 URL query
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

    // 第 6 輪審查 JL：授權碼只能用一次，逾時不重試（可能已被 Twitch 處理）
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
    // 第 6 輪審查 CR：token 沒有 user:read:email 時 /helix/users 不回 email，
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

    // AEY（#69）：deadline 剩餘小於設定 timeout 時，每 attempt 的
    // axios timeout 以剩餘為準（設定 0 不限時也不例外，見實作註解）
    it("caps attempt timeout by login deadline remaining (AEY #69)", async () => {
      mockedAxios.get.mockResolvedValueOnce({ data: { data: [{ id: "1" }] } });
      await client.getUserInfo("t", { deadlineAt: Date.now() + 5_000 });
      const config = mockedAxios.get.mock.calls[0][1] as { timeout: number };
      expect(config.timeout).toBeGreaterThan(0);
      expect(config.timeout).toBeLessThanOrEqual(5_000);
    });

    it("does not call Twitch when deadline already passed (AEY #69)", async () => {
      await expect(client.getUserInfo("t", { deadlineAt: Date.now() - 1 })).rejects.toThrow(
        /deadline/
      );
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it("should return undefined if no user data", async () => {
      mockedAxios.get.mockResolvedValueOnce({ data: { data: [] } });
      const user = await client.getUserInfo("t");
      expect(user).toBeUndefined();
    });
  });

  describe("getBroadcasterSubscriptions", () => {
    it("should aggregate subscription tiers", async () => {
      mockedAxios.get.mockResolvedValueOnce({
        data: {
          total: 3,
          data: [{ tier: "1000" }, { tier: "2000" }, { tier: "3000" }],
          pagination: {},
        },
      });

      const res = await client.getBroadcasterSubscriptions("at", "bid");
      expect(res.total).toBe(3);
      expect(res.byTier.tier1).toBe(1);
      expect(res.byTier.tier2).toBe(1);
      expect(res.byTier.tier3).toBe(1);
    });

    it("should handle 401 Unauthorized", async () => {
      (axios.get as jest.Mock).mockRejectedValue({
        isAxiosError: true,
        response: { status: 401 },
      });
      await expect(client.getBroadcasterSubscriptions("at", "id")).rejects.toThrow(/Unauthorized/);
    });

    it("should handle 403 Forbidden", async () => {
      (axios.get as jest.Mock).mockRejectedValue({
        isAxiosError: true,
        response: { status: 403 },
      });
      await expect(client.getBroadcasterSubscriptions("at", "id")).rejects.toThrow(/Forbidden/);
    });

    it("should handle 429 Rate Limit", async () => {
      (axios.get as jest.Mock).mockRejectedValue({
        isAxiosError: true,
        response: { status: 429 },
      });
      await expect(client.getBroadcasterSubscriptions("at", "id")).rejects.toThrow(/Rate limit/);
    });

    // 第 6 輪審查 PE：axios 逾時丟 TimeoutError，不被通用訊息吞掉
    it("throws TimeoutError on axios timeout (PE)", async () => {
      const { TimeoutError } = await import("../timeout.utils");
      mockedAxios.get.mockRejectedValueOnce({
        isAxiosError: true,
        code: "ECONNABORTED",
        message: "timeout of 20000ms exceeded",
      });
      await expect(client.getBroadcasterSubscriptions("at", "id")).rejects.toBeInstanceOf(
        TimeoutError
      );
    });

    // 第 6 輪審查 PK：整體逾時（PJ）第二頁開始前丟 TimeoutError
    it("throws TimeoutError when overall budget exceeded (PJ/PK)", async () => {
      const { TimeoutError } = await import("../timeout.utils");
      mockedAxios.get.mockResolvedValueOnce({
        data: { data: [{ tier: "1000" }], pagination: { cursor: "c1" } },
      });
      const nowSpy = jest.spyOn(Date, "now");
      let nowCalls = 0;
      nowSpy.mockImplementation(() => (++nowCalls <= 2 ? 0 : 61000));
      await expect(client.getBroadcasterSubscriptions("at", "id")).rejects.toBeInstanceOf(
        TimeoutError
      );
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
      nowSpy.mockRestore();
    });

    it("should handle generic errors", async () => {
      mockedAxios.get.mockRejectedValueOnce(new Error("Network Error"));
      await expect(client.getBroadcasterSubscriptions("at", "id")).rejects.toThrow(/Failed to get/);
    });

    it("should use empty array when response.data.data is missing", async () => {
      mockedAxios.get.mockResolvedValueOnce({ data: { pagination: {} } });

      const res = await client.getBroadcasterSubscriptions("at", "bid");
      expect(res.total).toBe(0);
      expect(res.byTier).toEqual({ tier1: 0, tier2: 0, tier3: 0 });
    });

    it("should throw when pagination exceeds max pages", async () => {
      for (let i = 0; i < 100; i += 1) {
        mockedAxios.get.mockResolvedValueOnce({
          data: { data: [], pagination: { cursor: `cursor-${i}` } },
        });
      }

      await expect(client.getBroadcasterSubscriptions("at", "bid")).rejects.toThrow(
        /Failed to get broadcaster subscriptions/
      );
    });

    it("should map axios 500 to generic subscription failure", async () => {
      mockedAxios.get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } });

      await expect(client.getBroadcasterSubscriptions("at", "id")).rejects.toThrow(
        "Failed to get broadcaster subscriptions from Twitch"
      );
    });
  });

  describe("refreshAccessToken", () => {
    it("refreshes token successfully", async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: "new-at", refresh_token: "new-rt", expires_in: 3600 },
      });

      const res = await client.refreshAccessToken("refresh-token");
      expect(res.access_token).toBe("new-at");
      // AEL #34：secret/refresh_token 走 form body，不進 URL query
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
      // ABS：500 會重試，三次都排滿才算真的走到 generic（舊版只排一次，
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

    // 第 6 輪審查 ABS：歧義嘗試（逾時/5xx，Twitch 可能已處理並輪替、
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

    // ABS：ECONNREFUSED 發生在 connect 階段、保證未送達，是最安全的
    // 重試對象，補進可重試清單（JL 的 isPreSendOAuthError 本就含它）。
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
});
