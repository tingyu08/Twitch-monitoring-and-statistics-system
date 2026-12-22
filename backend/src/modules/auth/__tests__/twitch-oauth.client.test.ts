import axios from "axios";
import { TwitchOAuthClient, exchangeCodeForToken, fetchTwitchUser } from "../twitch-oauth.client";

jest.mock("axios");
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
      expect(mockedAxios.post).toHaveBeenCalled();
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
      const { TimeoutError } = await import("../../../utils/timeout.utils");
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
      const { TimeoutError } = await import("../../../utils/timeout.utils");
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
      mockedAxios.post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } });

      await expect(client.refreshAccessToken("refresh")).rejects.toThrow(
        "Failed to refresh access token"
      );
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
