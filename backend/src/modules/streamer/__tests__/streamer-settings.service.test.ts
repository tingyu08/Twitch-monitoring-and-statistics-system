jest.mock("../../../utils/image-host-warn", () => ({ warnUnknownImageHost: jest.fn() }));
jest.mock("../../../db/prisma", () => ({
  prisma: {
    streamer: {
      findUnique: jest.fn(),
    },
    twitchToken: {
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
  },
}));

// 第 3 輪審查 H2/M6：refresh 走共用的 token-refresh helper；遊戲搜尋走
// twurpleAuthService 的 app provider。兩個都在此 mock。
jest.mock("../../../services/token-refresh", () => ({
  refreshAndPersistToken: jest.fn(),
  // VK（ERR-5）：照真邏輯以型別判斷
  isRefreshTokenInvalidError: (error: unknown) =>
    error instanceof jest.requireActual("../../../utils/errors").RefreshTokenInvalidError,
}));

jest.mock("../../../services/twurple-auth.service", () => ({
  twurpleAuthService: {
    getAppAuthProvider: jest.fn(),
    getClientId: jest.fn().mockReturnValue("test-client-id"),
  },
}));

jest.mock("../../../config/env", () => ({
  env: {
    twitchClientId: "test-client-id",
  },
}));

jest.mock("../../../utils/crypto.utils", () => ({
  decryptToken: jest.fn(),
  encryptToken: jest.fn((value: string) => `enc:${value}`),
}));

jest.mock("../../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../template.service", () => ({
  templateService: {
    create: jest.fn(),
    findAll: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
}));

import { prisma } from "../../../db/prisma";
import { decryptToken } from "../../../utils/crypto.utils";
import { refreshAndPersistToken } from "../../../services/token-refresh";
import { twurpleAuthService } from "../../../services/twurple-auth.service";
import { logger } from "../../../utils/logger";
import { warnUnknownImageHost } from "../../../utils/image-host-warn";
import {
  BadRequestError,
  RefreshTokenInvalidError,
  TokenRevokedError,
  TwitchReauthRequiredError,
  TwitchUpstreamError,
} from "../../../utils/errors";
import { StreamerSettingsService, twitchRetryAfterMs } from "../streamer-settings.service";
import { templateService } from "../template.service";

describe("StreamerSettingsService", () => {
  let service: StreamerSettingsService;
  let fetchMock: jest.Mock;
  let mockRefreshAndPersistToken: jest.Mock;
  let mockGetAppAccessToken: jest.Mock;
  let mockTemplateCreate: jest.Mock;
  let mockTemplateFindAll: jest.Mock;
  let mockTemplateUpdate: jest.Mock;
  let mockTemplateDelete: jest.Mock;

  const streamerWithToken = {
    id: "streamer-1",
    twitchUserId: "broadcaster-1",
    twitchTokens: [
      {
        id: "token-1",
        accessToken: "enc-access",
        refreshToken: "enc-refresh",
      },
    ],
  };

  const mockResponse = (
    payload: {
      ok: boolean;
      status: number;
      json?: unknown;
      text?: string;
    } = { ok: true, status: 200 }
  ) =>
    ({
      ok: payload.ok,
      status: payload.status,
      json: jest.fn().mockResolvedValue(payload.json ?? {}),
      text: jest.fn().mockResolvedValue(payload.text ?? ""),
    }) as unknown as Response;

  beforeEach(() => {
    jest.clearAllMocks();

    service = new StreamerSettingsService();

    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    (prisma.streamer.findUnique as jest.Mock).mockResolvedValue(streamerWithToken);
    // AAR 世代守衛標記讀列：預設仍是失敗的那支 refresh
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "enc-refresh",
    });
    (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({
      id: "token-2",
      accessToken: "enc-search-access",
    });

    (decryptToken as jest.Mock).mockImplementation((token: string) => `dec:${token}`);
    mockRefreshAndPersistToken = refreshAndPersistToken as jest.Mock;
    mockRefreshAndPersistToken.mockResolvedValue({
      accessToken: "new-access-token",
      expiresIn: 3600,
    });
    mockGetAppAccessToken = jest.fn().mockResolvedValue({ accessToken: "test-access-token" });
    (twurpleAuthService.getAppAuthProvider as jest.Mock).mockResolvedValue({
      getAppAccessToken: mockGetAppAccessToken,
    });

    mockTemplateCreate = templateService.create as jest.Mock;
    mockTemplateFindAll = templateService.findAll as jest.Mock;
    mockTemplateUpdate = templateService.update as jest.Mock;
    mockTemplateDelete = templateService.delete as jest.Mock;
  });

  describe("getChannelInfo", () => {
    // 第 6 輪審查 CP N2：沒有 active token 要丟 TwitchReauthRequiredError（403），不是 null（404）。
    it("throws TwitchReauthRequiredError when streamer has no active token", async () => {
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({
        id: "streamer-1",
        twitchUserId: "broadcaster-1",
        twitchTokens: [],
      });

      const promise = service.getChannelInfo("streamer-1");
      await expect(promise).rejects.toBeInstanceOf(TwitchReauthRequiredError);
      await expect(promise).rejects.toMatchObject({
        statusCode: 403,
        code: "TWITCH_REAUTH_REQUIRED",
      });
      expect(logger.warn).toHaveBeenCalledWith(
        "StreamerSettings",
        // 第 6 輪審查 EH：streamerId 以 hashLogId 記錄，不得出現明文
        expect.not.stringContaining("streamer-1")
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns null when the streamer itself is missing", async () => {
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.getChannelInfo("streamer-1")).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("throws TwitchReauthRequiredError on 401 when there is no refresh token", async () => {
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({
        ...streamerWithToken,
        twitchTokens: [{ id: "token-1", accessToken: "enc-access", refreshToken: null }],
      });
      fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 401 }));

      await expect(service.getChannelInfo("streamer-1")).rejects.toBeInstanceOf(
        TwitchReauthRequiredError
      );
      expect(mockRefreshAndPersistToken).not.toHaveBeenCalled();
    });

    it("throws when Twitch API returns non-ok response", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 500 }));

      await expect(service.getChannelInfo("streamer-1")).rejects.toThrow("Twitch API error: 500");
    });

    it("returns null when channel payload has no data item", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: true, status: 200, json: { data: [] } }));

      const result = await service.getChannelInfo("streamer-1");

      expect(result).toBeNull();
    });

    it("maps channel info and defaults language to zh", async () => {
      fetchMock.mockResolvedValue(
        mockResponse({
          ok: true,
          status: 200,
          json: {
            data: [
              {
                title: "Live Title",
                game_id: "123",
                game_name: "Some Game",
                tags: ["tag1", "tag2"],
              },
            ],
          },
        })
      );

      const result = await service.getChannelInfo("streamer-1");

      expect(result).toEqual({
        title: "Live Title",
        gameId: "123",
        gameName: "Some Game",
        tags: ["tag1", "tag2"],
        language: "zh",
      });
    });

    it("maps channel info with empty Twitch fields to local defaults", async () => {
      fetchMock.mockResolvedValue(
        mockResponse({
          ok: true,
          status: 200,
          json: {
            data: [
              {
                broadcaster_language: "ja",
              },
            ],
          },
        })
      );

      const result = await service.getChannelInfo("streamer-1");

      expect(result).toEqual({
        title: "",
        gameId: "",
        gameName: "",
        tags: [],
        language: "ja",
      });
    });

    it("refreshes token on 401 and retries successfully", async () => {
      fetchMock
        .mockResolvedValueOnce(mockResponse({ ok: false, status: 401 }))
        .mockResolvedValueOnce(
          mockResponse({
            ok: true,
            status: 200,
            json: {
              data: [
                {
                  title: "Recovered",
                  game_id: "g-1",
                  game_name: "Recovered Game",
                  tags: [],
                  broadcaster_language: "en",
                },
              ],
            },
          })
        );

      const result = await service.getChannelInfo("streamer-1");

      expect(result?.title).toBe("Recovered");
      expect(mockRefreshAndPersistToken).toHaveBeenCalledWith("token-1", "enc-refresh");
      // DB 更新由共用的 refresh helper 做（已 mock），service 不自己再寫。
      expect(prisma.twitchToken.update).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "https://api.twitch.tv/helix/channels?broadcaster_id=broadcaster-1",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({ Authorization: "Bearer dec:enc-access" }),
        })
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "https://api.twitch.tv/helix/channels?broadcaster_id=broadcaster-1",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({ Authorization: "Bearer new-access-token" }),
        })
      );
    });

    it("does not update the DB when refresh fails transiently (H2)", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 401 }));
      mockRefreshAndPersistToken.mockRejectedValue(new Error("Failed to refresh access token"));

      const promise = service.getChannelInfo("streamer-1");
      await expect(promise).rejects.toThrow(
        "Token expired and refresh failed. Please re-authenticate."
      );
      // 第 6 輪審查 CP N2：暫時性刷新失敗不是授權失效，維持一般錯誤（500）。
      await expect(promise).rejects.not.toBeInstanceOf(TwitchReauthRequiredError);

      expect(prisma.twitchToken.update).not.toHaveBeenCalled();
    });

    it("marks token INVALID with failureCount=MAX when the refresh token is dead (H2)", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 401 }));
      mockRefreshAndPersistToken.mockRejectedValue(new RefreshTokenInvalidError());

      const promise = service.getChannelInfo("streamer-1");
      await expect(promise).rejects.toThrow(
        "Token expired and refresh failed. Please re-authenticate."
      );
      // 第 6 輪審查 CP N2：refresh token 已死 → 需要重新授權。
      await expect(promise).rejects.toBeInstanceOf(TwitchReauthRequiredError);

      expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
        where: { id: "token-1", refreshToken: "enc-refresh", status: { not: "revoked" } },
        data: { status: "invalid", failureCount: 3 },
      });
    });
  });

  // AAR：標記 superseded（別路徑已換新 pair）回 generic 暫時錯誤，
  // 不誤報重新授權；刷新期間被 REVOKED 回重新授權 403。
  it("does not demand reauth when the invalid mark is superseded (AAR)", async () => {
    fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 401 }));
    mockRefreshAndPersistToken.mockRejectedValue(new RefreshTokenInvalidError());
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "enc-other",
    });
    const promise = service.getChannelInfo("streamer-1");
    await expect(promise).rejects.toThrow(
      "Token expired and refresh failed. Please re-authenticate."
    );
    await expect(promise).rejects.not.toBeInstanceOf(TwitchReauthRequiredError);
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
  });

  it("demands reauth when revoked during refresh (AAR)", async () => {
    fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 401 }));
    mockRefreshAndPersistToken.mockRejectedValue(new TokenRevokedError());
    const promise = service.getChannelInfo("streamer-1");
    await expect(promise).rejects.toBeInstanceOf(TwitchReauthRequiredError);
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
  });

  describe("updateChannelInfo", () => {
    it("throws when streamer or token cannot be found", async () => {
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.updateChannelInfo("missing-streamer", { title: "x" })).rejects.toThrow(
        "Streamer not found or no valid token"
      );
    });

    it("patches channel info and returns true", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: true, status: 204 }));

      const result = await service.updateChannelInfo("streamer-1", {
        title: "New Title",
        gameId: "game-99",
        tags: ["rpg"],
        language: "en",
      });

      expect(result).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.twitch.tv/helix/channels?broadcaster_id=broadcaster-1",
        expect.objectContaining({
          method: "PATCH",
          headers: {
            "Client-Id": "test-client-id",
            Authorization: "Bearer dec:enc-access",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            title: "New Title",
            game_id: "game-99",
            tags: ["rpg"],
            broadcaster_language: "en",
          }),
          signal: expect.any(AbortSignal), // 第 6 輪審查 FT
        })
      );
    });

    it("builds patch body without title when title is undefined", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: true, status: 204 }));

      const result = await service.updateChannelInfo("streamer-1", {
        gameId: "game-only",
      });

      expect(result).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.twitch.tv/helix/channels?broadcaster_id=broadcaster-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ game_id: "game-only" }),
        })
      );
    });

    // 第 6 輪審查 CG N3：gameId "" 要原樣送給 Twitch（game_id: "" 代表移除分類）。
    it("forwards empty gameId to Twitch to clear the category", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: true, status: 204 }));

      await service.updateChannelInfo("streamer-1", { gameId: "" });

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.twitch.tv/helix/channels?broadcaster_id=broadcaster-1",
        expect.objectContaining({ body: JSON.stringify({ game_id: "" }) })
      );
    });

    it("logs API text body and throws when update fails", async () => {
      fetchMock.mockResolvedValue(
        mockResponse({ ok: false, status: 400, text: "invalid request payload" })
      );

      const promise = service.updateChannelInfo("streamer-1", { title: "bad" });
      // 第 6 輪審查 BK N5：Twitch 4xx 內容錯誤要包成可辨識的 BadRequestError。
      await expect(promise).rejects.toBeInstanceOf(BadRequestError);
      await expect(promise).rejects.toMatchObject({
        message: "Twitch API error: 400",
        statusCode: 400,
        code: "TWITCH_CHANNEL_UPDATE_REJECTED",
      });

      expect(logger.error).toHaveBeenCalledWith(
        "StreamerSettings",
        "updateChannelInfo error:",
        "invalid request payload"
      );
    });

    // 第 6 輪審查 CP N2：刷新成功後 Twitch 仍回 401（如缺 scope）→ 需要重新授權。
    it("throws TwitchReauthRequiredError when Twitch still returns 401 after refresh", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 401 }));

      await expect(
        service.updateChannelInfo("streamer-1", { tags: ["rpg"] })
      ).rejects.toBeInstanceOf(TwitchReauthRequiredError);
      expect(mockRefreshAndPersistToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("throws TwitchReauthRequiredError when updating without an active token", async () => {
      (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({
        ...streamerWithToken,
        twitchTokens: [],
      });

      await expect(
        service.updateChannelInfo("streamer-1", { tags: ["rpg"] })
      ).rejects.toBeInstanceOf(TwitchReauthRequiredError);
    });

    it.each([403, 429, 500])("maps Twitch %i to TwitchUpstreamError (AET #71)", async (status) => {
      fetchMock.mockResolvedValue(mockResponse({ ok: false, status, text: "nope" }));

      const promise = service.updateChannelInfo("streamer-1", { title: "x" });
      await expect(promise).rejects.toThrow(`Twitch API error: ${status}`);
      await expect(promise).rejects.not.toBeInstanceOf(BadRequestError);
      await expect(promise).rejects.toBeInstanceOf(TwitchUpstreamError);
      await expect(promise).rejects.toMatchObject({
        upstreamStatus: status,
        statusCode: status === 429 ? 429 : 502,
        code: status === 429 ? "TWITCH_RATE_LIMITED" : "TWITCH_UPSTREAM_UNAVAILABLE",
      });
    });
  });

  describe("searchGames", () => {
    it("returns empty when query is too short", async () => {
      const result = await service.searchGames("a");

      expect(result).toEqual([]);
      expect(prisma.twitchToken.findFirst).not.toHaveBeenCalled();
    });

    it("throws and warns when app provider credentials are missing (M6/LP)", async () => {
      (twurpleAuthService.getAppAuthProvider as jest.Mock).mockRejectedValue(
        new Error("Missing TWITCH_CLIENT_ID or TWITCH_CLIENT_SECRET")
      );

      await expect(service.searchGames("elden ring")).rejects.toThrow("Game search unavailable");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "StreamerSettings",
        "Missing Twitch credentials for game search",
        expect.any(Error)
      );
    });

    it("forces a fresh app token once on 401 and retries (M6)", async () => {
      fetchMock
        .mockResolvedValueOnce(mockResponse({ ok: false, status: 401 }))
        .mockResolvedValueOnce(
          mockResponse({
            ok: true,
            status: 200,
            json: {
              data: [
                { id: "1", name: "Elden Ring", box_art_url: "https://img/{width}x{height}.jpg" },
              ],
            },
          })
        );
      mockGetAppAccessToken
        .mockResolvedValueOnce({ accessToken: "app-token-1" })
        .mockResolvedValueOnce({ accessToken: "app-token-2" });

      const result = await service.searchGames("elden ring");

      expect(result).toEqual([{ id: "1", name: "Elden Ring", boxArtUrl: "https://img/52x72.jpg" }]);
      // ABA 接線：box art 攝入點要檢查 host 是否在前端白名單
      expect(warnUnknownImageHost).toHaveBeenCalledWith("boxArt", "https://img/52x72.jpg");
      expect(mockGetAppAccessToken).toHaveBeenCalledTimes(2);
      expect(mockGetAppAccessToken).toHaveBeenNthCalledWith(2, true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("throws when Twitch search API is non-ok (LP)", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 503 }));

      await expect(service.searchGames("elden ring")).rejects.toThrow("Game search unavailable");
      // 第 6 輪審查 NU：tsconfig lib 為 ES2020 無 Array.prototype.at，
      // CI Typecheck tests（tsconfig.test.json）會 TS2550 擋下部署
      expect(fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1].signal).toBeInstanceOf(
        AbortSignal
      );
    });

    // ACC：getAppAccessToken 無自有逾時（Twurple 底層 fetch 無 signal，
    // undici 預設約 300 秒），卡死時 handler 遠超前端 search 30 秒。
    // 取 token 卡死須在自有逾時內以 unavailable 失敗、不打 categories。
    it("times out when getting the app access token hangs (ACC)", async () => {
      jest.useFakeTimers();
      try {
        let resolveToken: (value: unknown) => void = () => undefined;
        mockGetAppAccessToken.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveToken = resolve;
            })
        );
        let settled = false;
        const pending = service.searchGames("elden ring");
        void pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          }
        );
        const assertion = expect(pending).rejects.toThrow("Game search unavailable");
        await jest.advanceTimersByTimeAsync(9_999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        await assertion;
        expect(fetchMock).not.toHaveBeenCalled();
        // 逾時分類進 log（自家 TimeoutError 固定訊息分段），不印原始錯誤
        expect(logger.warn).toHaveBeenCalledWith("StreamerSettings", "Game search failed", {
          name: "TimeoutError",
          message: "Game search app token timed out",
        });
        // 晚到 token 不補打 categories、不再記 log
        const warnCalls = (logger.warn as jest.Mock).mock.calls.length;
        resolveToken({ accessToken: "late-token" });
        await jest.advanceTimersByTimeAsync(0);
        expect(fetchMock).not.toHaveBeenCalled();
        expect((logger.warn as jest.Mock).mock.calls.length).toBe(warnCalls);
      } finally {
        jest.useRealTimers();
      }
    });

    // ACC：401 後強制換新 app token 同樣要有逾時，不可只包第一次。
    it("times out when the forced app token refresh hangs (ACC)", async () => {
      jest.useFakeTimers();
      try {
        fetchMock.mockResolvedValueOnce(mockResponse({ ok: false, status: 401 }));
        let rejectToken: (reason: unknown) => void = () => undefined;
        mockGetAppAccessToken
          .mockResolvedValueOnce({ accessToken: "app-token-1" })
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectToken = reject;
              })
          );
        let settled = false;
        const pending = service.searchGames("elden ring");
        void pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          }
        );
        const assertion = expect(pending).rejects.toThrow("Game search unavailable");
        await jest.advanceTimersByTimeAsync(9_999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        await assertion;
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith("StreamerSettings", "Game search failed", {
          name: "TimeoutError",
          message: "Game search forced app token refresh timed out",
        });
        // 晚到 rejection 由 race 接住：不補記 log、不 unhandled
        const warnCalls = (logger.warn as jest.Mock).mock.calls.length;
        rejectToken(new Error("late token failure"));
        await jest.advanceTimersByTimeAsync(0);
        expect((logger.warn as jest.Mock).mock.calls.length).toBe(warnCalls);
      } finally {
        jest.useRealTimers();
      }
    });

    it("throws when fetch throws (LP)", async () => {
      fetchMock.mockRejectedValue(new Error("network down"));

      await expect(service.searchGames("elden ring")).rejects.toThrow("Game search unavailable");
    });

    it("maps Twitch categories and rewrites box art size", async () => {
      fetchMock.mockResolvedValue(
        mockResponse({
          ok: true,
          status: 200,
          json: {
            data: [
              {
                id: "33214",
                name: "Fortnite",
                box_art_url: "https://img/{width}x{height}.jpg",
              },
            ],
          },
        })
      );

      const result = await service.searchGames("final fantasy xiv");

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.twitch.tv/helix/search/categories?query=final%20fantasy%20xiv&first=10",
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          headers: {
            "Client-Id": "test-client-id",
            Authorization: "Bearer test-access-token",
          },
        })
      );
      expect(result).toEqual([
        {
          id: "33214",
          name: "Fortnite",
          boxArtUrl: "https://img/52x72.jpg",
        },
      ]);
    });

    it("maps games with missing box art url to empty string", async () => {
      fetchMock.mockResolvedValue(
        mockResponse({
          ok: true,
          status: 200,
          json: {
            data: [
              {
                id: "509658",
                name: "Just Chatting",
              },
            ],
          },
        })
      );

      const result = await service.searchGames("just chatting");

      expect(result).toEqual([
        {
          id: "509658",
          name: "Just Chatting",
          boxArtUrl: "",
        },
      ]);
    });

    it("returns empty array when Twitch categories data is missing", async () => {
      fetchMock.mockResolvedValue(
        mockResponse({
          ok: true,
          status: 200,
          json: {},
        })
      );

      const result = await service.searchGames("monster hunter");

      expect(result).toEqual([]);
    });

    it("uses GET as default method in internal channel request", async () => {
      fetchMock.mockResolvedValue(mockResponse({ ok: true, status: 200 }));

      await (service as any).executeChannelApiRequest(
        "streamer-1",
        {
          id: "token-1",
          accessToken: "enc-access",
          refreshToken: null,
        },
        "broadcaster-1",
        {}
      );

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.twitch.tv/helix/channels?broadcaster_id=broadcaster-1",
        expect.objectContaining({
          method: "GET",
          headers: {
            "Client-Id": "test-client-id",
            Authorization: "Bearer dec:enc-access",
          },
        })
      );
    });
  });

  describe("template delegation", () => {
    it("delegates createTemplate to templateService.create", async () => {
      const created = { id: "tpl-1" };
      mockTemplateCreate.mockResolvedValue(created);

      const result = await service.createTemplate("streamer-1", {
        templateName: "My Template",
        title: "Title",
      });

      expect(mockTemplateCreate).toHaveBeenCalledWith("streamer-1", {
        templateName: "My Template",
        title: "Title",
      });
      expect(result).toBe(created);
    });

    it("delegates getTemplates to templateService.findAll", async () => {
      const templates = [{ id: "tpl-1" }, { id: "tpl-2" }];
      mockTemplateFindAll.mockResolvedValue(templates);

      const result = await service.getTemplates("streamer-1");

      expect(mockTemplateFindAll).toHaveBeenCalledWith("streamer-1");
      expect(result).toEqual(templates);
    });

    it("returns updated template from updateTemplate", async () => {
      const updated = { id: "tpl-1", templateName: "Updated" };
      mockTemplateUpdate.mockResolvedValue(updated);

      const result = await service.updateTemplate("streamer-1", "tpl-1", {
        templateName: "Updated",
      });

      expect(mockTemplateUpdate).toHaveBeenCalledWith("tpl-1", "streamer-1", {
        templateName: "Updated",
      });
      expect(result).toBe(updated);
    });

    it("throws not-found error when updateTemplate returns null", async () => {
      mockTemplateUpdate.mockResolvedValue(null);

      await expect(
        service.updateTemplate("streamer-1", "tpl-missing", { templateName: "Nope" })
      ).rejects.toThrow("Template not found or permission denied");
    });

    it("returns true when deleteTemplate succeeds", async () => {
      mockTemplateDelete.mockResolvedValue(true);

      await expect(service.deleteTemplate("streamer-1", "tpl-1")).resolves.toBe(true);
      expect(mockTemplateDelete).toHaveBeenCalledWith("tpl-1", "streamer-1");
    });

    it("throws not-found error when deleteTemplate returns false", async () => {
      mockTemplateDelete.mockResolvedValue(false);

      await expect(service.deleteTemplate("streamer-1", "tpl-missing")).rejects.toThrow(
        "Template not found or permission denied"
      );
    });
  });

  describe("twitchRetryAfterMs (AET #71)", () => {
    const headers = (map: Record<string, string>) => ({
      get: (name: string) => map[name] ?? null,
    });
    it("Retry-After 秒數換算並夾 1-60 秒", () => {
      expect(twitchRetryAfterMs(headers({ "retry-after": "5" }))).toBe(5000);
      expect(twitchRetryAfterMs(headers({ "retry-after": "0" }))).toBe(1000);
      expect(twitchRetryAfterMs(headers({ "retry-after": "3600" }))).toBe(60000);
    });
    it("無 Retry-After 時用 Ratelimit-Reset epoch 秒換算", () => {
      const now = 1_700_000_000_000;
      expect(twitchRetryAfterMs(headers({ "ratelimit-reset": String(now / 1000 + 30) }), now)).toBe(
        30000
      );
    });
    it("都沒有/不合法回 undefined", () => {
      expect(twitchRetryAfterMs(headers({}))).toBeUndefined();
      expect(twitchRetryAfterMs(headers({ "retry-after": "soon" }))).toBeUndefined();
      expect(twitchRetryAfterMs(undefined)).toBeUndefined();
    });
  });
});
