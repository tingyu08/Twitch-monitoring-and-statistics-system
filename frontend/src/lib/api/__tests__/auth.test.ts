import {
  captureAuthEpoch,
  extractUser,
  getMe,
  isAuthEpochCurrent,
  isStreamer,
  isUserInfo,
  isViewer,
  logout,
  prepareLoginRedirect,
  startLoginRedirect,
  resetAuthEpochForTests,
} from "../auth";
import { httpClient } from "../httpClient";

jest.mock("../httpClient");

const mockHttpClient = httpClient as jest.MockedFunction<typeof httpClient>;

describe("auth.ts", () => {
  const streamerUser = {
    role: "streamer" as const,
    streamerId: "123",
    twitchUserId: "tw123",
    displayName: "TestStreamer",
    avatarUrl: "https://example.com/avatar.jpg",
    channelUrl: "https://twitch.tv/teststreamer",
    consentedAt: null,
    consentVersion: null,
    grantedScopes: null,
  };

  const viewerUser = {
    role: "viewer" as const,
    viewerId: "viewer-1",
    twitchUserId: "tw-viewer",
    displayName: "TestViewer",
    avatarUrl: "https://example.com/viewer.jpg",
    consentedAt: null,
    consentVersion: 1,
    grantedScopes: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    resetAuthEpochForTests();
    localStorage.clear();
    global.fetch = jest.fn();
  });

  describe("type guards", () => {
    it("isStreamer should return true only for streamer role", () => {
      expect(isStreamer(streamerUser)).toBe(true);
      expect(isStreamer(viewerUser)).toBe(false);
    });

    it("isViewer should return true for viewer role", () => {
      expect(isViewer(viewerUser)).toBe(true);
    });

    it("isViewer should return false for streamer without viewerId", () => {
      expect(isViewer(streamerUser)).toBe(false);
    });

    it("isViewer should return true for streamer with viewerId", () => {
      expect(isViewer({ ...streamerUser, viewerId: "viewer-as-streamer" })).toBe(true);
    });
  });

  describe("getMe", () => {
    it("should call httpClient with correct endpoint", async () => {
      mockHttpClient.mockResolvedValueOnce(streamerUser);

      const result = await getMe();

      expect(mockHttpClient).toHaveBeenCalledWith("/api/auth/me", {
        silentStatuses: [401],
        validate: expect.any(Function),
      });
      expect(result).toEqual(streamerUser);
    });

    it("should return nested user when response shape is { user }", async () => {
      mockHttpClient.mockResolvedValueOnce({ user: viewerUser });

      await expect(getMe()).resolves.toEqual(viewerUser);
    });

    it("should throw for invalid response payload", async () => {
      mockHttpClient.mockResolvedValueOnce({} as never);

      await expect(getMe()).rejects.toThrow("Invalid response from server");
    });

    it("should propagate errors from httpClient", async () => {
      const error = new Error("Network error");
      mockHttpClient.mockRejectedValueOnce(error);

      await expect(getMe()).rejects.toThrow("Network error");
    });

    it("should block while logout_pending is true and clear marker after successful logout", async () => {
      localStorage.setItem("logout_pending", "true");
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ message: "Logged out successfully" }),
      } as Response);

      await expect(getMe()).rejects.toThrow("Logging out");

      expect(global.fetch).toHaveBeenCalledWith("/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: expect.any(AbortSignal),
      });
      expect(localStorage.getItem("logout_pending")).toBeNull();
      expect(mockHttpClient).not.toHaveBeenCalled();
    });

    it("should keep logout_pending marker when logout attempt fails", async () => {
      localStorage.setItem("logout_pending", "true");
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 500,
      } as Response);

      await expect(getMe()).rejects.toThrow("Logging out");

      expect(localStorage.getItem("logout_pending")).toBe("true");
      expect(mockHttpClient).not.toHaveBeenCalled();
    });
  });

  describe("prepareLoginRedirect (TG)", () => {
    it("blocks login and keeps marker when pending logout fails", async () => {
      localStorage.setItem("logout_pending", "true");
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 502 } as Response);
      await expect(prepareLoginRedirect()).resolves.toBe(false);
      expect(localStorage.getItem("logout_pending")).toBe("true");
    });
    it("allows login after pending logout succeeds", async () => {
      localStorage.setItem("logout_pending", "true");
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ message: "ok" }),
      } as Response);
      await expect(prepareLoginRedirect()).resolves.toBe(true);
      expect(localStorage.getItem("logout_pending")).toBeNull();
    });
  });

  describe("startLoginRedirect", () => {
    it.each([
      ["viewer", "/api/auth/login"],
      // 少了 reauth，登入路由會先清登入 cookie，取消授權就被登出
      ["viewerReauth", "/api/auth/login?reauth=1"],
      ["streamer", "/api/auth/login?mode=streamer"],
    ] as const)("navigates %s login to %s when no pending logout", async (mode, path) => {
      const navigate = jest.fn();
      await expect(startLoginRedirect(mode, navigate)).resolves.toBe(true);
      expect(navigate.mock.calls).toEqual([[path]]);
    });

    it("does not assign and returns false when pending logout fails", async () => {
      const navigate = jest.fn();
      localStorage.setItem("logout_pending", "true");
      (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 502 } as Response);
      await expect(startLoginRedirect("streamer", navigate)).resolves.toBe(false);
      expect(navigate).not.toHaveBeenCalled();
      expect(localStorage.getItem("logout_pending")).toBe("true");
    });
  });

  describe("auth epoch (round 6 AV)", () => {
    it("logout synchronously invalidates the epoch before the backend responds", async () => {
      const epoch = captureAuthEpoch();
      expect(epoch).not.toBeNull();

      let resolveFetch: (value: Response) => void = () => {};
      (global.fetch as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          })
      );

      const logoutPromise = logout();

      expect(captureAuthEpoch()).toBeNull();
      expect(isAuthEpochCurrent(epoch as number)).toBe(false);

      resolveFetch({
        ok: true,
        status: 200,
        json: async () => ({ message: "Logged out successfully" }),
      } as Response);
      await logoutPromise;
    });

    it("getMe started after logout clears the logged-out state on success", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ message: "Logged out successfully" }),
      } as Response);
      await logout();
      expect(captureAuthEpoch()).toBeNull();

      mockHttpClient.mockResolvedValueOnce(viewerUser);
      await expect(getMe()).resolves.toEqual(viewerUser);

      expect(captureAuthEpoch()).not.toBeNull();
    });

    it("getMe started before logout does not clear the logged-out state", async () => {
      let resolveMe: (value: typeof viewerUser) => void = () => {};
      mockHttpClient.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveMe = resolve;
          })
      );
      const getMePromise = getMe();

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ message: "Logged out successfully" }),
      } as Response);
      await logout();

      resolveMe(viewerUser);
      await expect(getMePromise).resolves.toEqual(viewerUser);
      expect(captureAuthEpoch()).toBeNull();
    });

    it("logout_pending retry does not clear the logged-out state", async () => {
      localStorage.setItem("logout_pending", "true");
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ message: "Logged out successfully" }),
      } as Response);

      await expect(getMe()).rejects.toThrow("Logging out");
      expect(captureAuthEpoch()).toBeNull();
    });
  });

  describe("logout", () => {
    it("should call fetch with correct endpoint and method", async () => {
      const mockResponse = { message: "Logged out successfully" };
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockResponse,
      } as Response);

      const result = await logout();

      expect(global.fetch).toHaveBeenCalledWith("/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: expect.any(AbortSignal),
      });
      expect(result).toEqual(mockResponse);
    });

    it("posts BMAD_LOGOUT to the extension before calling the backend (M2)", async () => {
      const postMessageSpy = jest.spyOn(window, "postMessage");
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ message: "Logged out successfully" }),
      } as Response);

      await logout();

      expect(postMessageSpy).toHaveBeenCalledWith({ type: "BMAD_LOGOUT" }, window.location.origin);
      // BMAD_LOGOUT 在 fetch 之前送出，後端失敗也不影響
      expect(postMessageSpy.mock.invocationCallOrder[0]).toBeLessThan(
        (global.fetch as jest.Mock).mock.invocationCallOrder[0]!
      );
      postMessageSpy.mockRestore();
    });

    it("still posts BMAD_LOGOUT when the backend call fails (M2)", async () => {
      const postMessageSpy = jest.spyOn(window, "postMessage");
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("Fetch failed"));

      await expect(logout()).rejects.toThrow("Fetch failed");
      expect(postMessageSpy).toHaveBeenCalledWith({ type: "BMAD_LOGOUT" }, window.location.origin);
      postMessageSpy.mockRestore();
    });

    it("should throw when response is not ok", async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 500,
      } as Response);

      await expect(logout()).rejects.toThrow("Request failed with status 500");
    });

    it("should propagate fetch rejection", async () => {
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("Fetch failed"));

      await expect(logout()).rejects.toThrow("Fetch failed");
    });
  });

  // /api/auth/me 形狀守衛。JWT claims 缺欄位時後端省略，
  // displayName/avatarUrl/channelUrl/twitchUserId 缺席仍須通過。
  describe("isUserInfo / extractUser", () => {
    it("accepts minimal streamer and viewer shapes", () => {
      expect(isUserInfo({ role: "streamer", streamerId: "s1" })).toBe(true);
      expect(isUserInfo({ role: "viewer", viewerId: "v1", consentedAt: null })).toBe(true);
      expect(isUserInfo(streamerUser)).toBe(true);
    });

    it("rejects HTML, empty object, bad role, and missing ids", () => {
      expect(isUserInfo("<html>challenge</html>")).toBe(false);
      expect(isUserInfo({})).toBe(false);
      expect(isUserInfo({ role: "admin", viewerId: "v1" })).toBe(false);
      expect(isUserInfo({ role: "viewer" })).toBe(false);
      expect(isUserInfo(null)).toBe(false);
    });

    it("rejects wrong-typed optional fields when present", () => {
      expect(isUserInfo({ role: "viewer", viewerId: "v1", displayName: 42 })).toBe(false);
      expect(isUserInfo({ role: "viewer", viewerId: "v1", consentVersion: "2" })).toBe(false);
    });

    it("extractUser unwraps { user } and rejects garbage", () => {
      expect(extractUser({ user: viewerUser })).toEqual(viewerUser);
      expect(extractUser(viewerUser)).toEqual(viewerUser);
      expect(extractUser("<html>")).toBeNull();
      expect(extractUser({ user: {} })).toBeNull();
    });
  });
});
