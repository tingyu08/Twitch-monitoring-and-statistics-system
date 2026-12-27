/**
 * 登入不降級保留前的存活探測測試。
 * 探測永不拋錯：無法判定一律 unknown 或 null，登入照常進行。
 */
jest.mock("../../db/prisma", () => ({
  prisma: {
    twitchToken: {
      findMany: jest.fn(),
    },
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn((encrypted: string) => {
    if (!encrypted.startsWith("enc:")) throw new Error("Token decryption failed");
    return encrypted.slice(4);
  }),
}));

jest.mock("../../utils/twitch-oauth.client", () => {
  const actual = jest.requireActual<typeof import("../../utils/twitch-oauth.client")>(
    "../../utils/twitch-oauth.client"
  );
  return {
    parseStoredScopes: actual.parseStoredScopes,
    shouldKeepExistingToken: actual.shouldKeepExistingToken,
    validateTwitchAccessToken: jest.fn(),
  };
});

jest.mock("../token-refresh", () => ({
  refreshAndPersistToken: jest.fn(),
  isRefreshTokenInvalidError: (error: unknown) =>
    error instanceof
    jest.requireActual<typeof import("../../utils/errors")>("../../utils/errors")
      .RefreshTokenInvalidError,
}));

import { prisma } from "../../db/prisma";
import { validateTwitchAccessToken } from "../../utils/twitch-oauth.client";
import { refreshAndPersistToken } from "../token-refresh";
import { probeKeepCandidateToken } from "../token-liveness";
import { RefreshTokenInvalidError, TokenRevokedError } from "../../utils/errors";

const mockedFindMany = prisma.twitchToken.findMany as jest.Mock;
const mockedValidate = validateTwitchAccessToken as jest.Mock;
const mockedRefresh = refreshAndPersistToken as jest.Mock;

const STREAMER_SCOPES = [
  "user:read:follows",
  "channel:read:subscriptions",
  "channel:manage:broadcast",
  "bits:read",
];

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "token-old",
    scopes: JSON.stringify(STREAMER_SCOPES),
    accessToken: "enc:old-access",
    refreshToken: "enc:old-refresh",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  };
}

function probe(overrides: Record<string, unknown> = {}) {
  return probeKeepCandidateToken({
    streamerId: "streamer-1",
    grantedScopes: ["user:read:follows"],
    isPinnedBot: false,
    twitchUserId: "tu-1",
    budgetMs: 10_000,
    ...overrides,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedFindMany.mockResolvedValue([makeRow()]);
  mockedValidate.mockResolvedValue({
    outcome: "valid",
    userId: "tu-1",
    scopes: STREAMER_SCOPES,
  });
  mockedRefresh.mockResolvedValue({ accessToken: "new-access", expiresIn: 3600 });
});

describe("probeKeepCandidateToken", () => {
  it("returns null when there is no existing token", async () => {
    mockedFindMany.mockResolvedValue([]);
    await expect(probe()).resolves.toBeNull();
    expect(mockedValidate).not.toHaveBeenCalled();
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("returns null when scope check would not keep the token anyway", async () => {
    mockedFindMany.mockResolvedValue([makeRow({ scopes: JSON.stringify(["user:read:follows"]) })]);
    await expect(probe()).resolves.toBeNull();
    expect(mockedValidate).not.toHaveBeenCalled();
  });

  it("returns null instead of throwing when the lookup fails", async () => {
    mockedFindMany.mockRejectedValue(new Error("db down"));
    await expect(probe()).resolves.toBeNull();
  });

  it("judges dead when the refresh token cannot be decrypted", async () => {
    mockedFindMany.mockResolvedValue([makeRow({ refreshToken: "corrupt" })]);
    await expect(probe()).resolves.toEqual({
      tokenId: "token-old",
      refreshPlain: null,
      verdict: "dead",
    });
    expect(mockedValidate).not.toHaveBeenCalled();
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("judges alive from validate without rotating the token", async () => {
    await expect(probe()).resolves.toEqual({
      tokenId: "token-old",
      refreshPlain: "old-refresh",
      verdict: "alive",
    });
    expect(mockedValidate).toHaveBeenCalledWith("old-access", expect.any(Number));
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("judges dead when validate reports a different Twitch user", async () => {
    mockedValidate.mockResolvedValue({
      outcome: "valid",
      userId: "tu-other",
      scopes: STREAMER_SCOPES,
    });
    await expect(probe()).resolves.toMatchObject({ verdict: "dead" });
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("judges dead when actual scopes no longer cover the login scopes", async () => {
    mockedValidate.mockResolvedValue({
      outcome: "valid",
      userId: "tu-1",
      scopes: ["user:read:follows"],
    });
    await expect(probe()).resolves.toMatchObject({ verdict: "dead" });
  });

  it("judges unknown on transient validate failure and does not refresh", async () => {
    mockedValidate.mockResolvedValue({ outcome: "transient" });
    await expect(probe()).resolves.toMatchObject({ verdict: "unknown" });
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("falls through to refresh probe when validate says access is dead", async () => {
    mockedValidate.mockResolvedValue({ outcome: "invalid" });
    await expect(probe()).resolves.toMatchObject({ verdict: "alive" });
    expect(mockedRefresh).toHaveBeenCalledWith("token-old", "enc:old-refresh");
  });

  it("judges dead when refresh is rejected by Twitch", async () => {
    mockedFindMany.mockResolvedValue([makeRow({ expiresAt: new Date(Date.now() - 1000) })]);
    mockedRefresh.mockRejectedValue(new RefreshTokenInvalidError());
    await expect(probe()).resolves.toMatchObject({ verdict: "dead" });
    // access 已過期不打 validate（必回 401，分不出過期與撤銷）
    expect(mockedValidate).not.toHaveBeenCalled();
  });

  it("judges dead when the row was manually revoked during refresh", async () => {
    mockedValidate.mockResolvedValue({ outcome: "invalid" });
    mockedRefresh.mockRejectedValue(new TokenRevokedError());
    await expect(probe()).resolves.toMatchObject({ verdict: "dead" });
  });

  it("judges unknown on transient refresh failure", async () => {
    mockedValidate.mockResolvedValue({ outcome: "invalid" });
    mockedRefresh.mockRejectedValue(new Error("Failed to refresh access token"));
    await expect(probe()).resolves.toMatchObject({ verdict: "unknown" });
  });

  it("heals via refresh when only the access token cannot be decrypted", async () => {
    mockedFindMany.mockResolvedValue([makeRow({ accessToken: "corrupt" })]);
    await expect(probe()).resolves.toMatchObject({ verdict: "alive" });
    expect(mockedValidate).not.toHaveBeenCalled();
    expect(mockedRefresh).toHaveBeenCalledWith("token-old", "enc:old-refresh");
  });

  it("keeps the pinned bot token when the probe cannot decide", async () => {
    mockedFindMany.mockResolvedValue([
      makeRow({ scopes: JSON.stringify([...STREAMER_SCOPES, "chat:read"]) }),
    ]);
    mockedValidate.mockResolvedValue({ outcome: "transient" });
    await expect(probe({ isPinnedBot: true })).resolves.toMatchObject({ verdict: "unknown" });
  });

  it("judges the pinned bot token dead when refresh is dead", async () => {
    mockedFindMany.mockResolvedValue([
      makeRow({
        scopes: JSON.stringify([...STREAMER_SCOPES, "chat:read"]),
        expiresAt: new Date(Date.now() - 1000),
      }),
    ]);
    mockedRefresh.mockRejectedValue(new RefreshTokenInvalidError());
    await expect(probe({ isPinnedBot: true })).resolves.toMatchObject({ verdict: "dead" });
  });

  it("bounds the whole probe by the budget and returns null on lookup timeout", async () => {
    jest.useFakeTimers();
    try {
      mockedFindMany.mockImplementation(() => new Promise(() => undefined));
      const pending = probe({ budgetMs: 1000 });
      await jest.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("judges unknown when refresh exceeds the remaining budget", async () => {
    jest.useFakeTimers();
    try {
      mockedValidate.mockResolvedValue({ outcome: "invalid" });
      mockedRefresh.mockImplementation(() => new Promise(() => undefined));
      const pending = probe({ budgetMs: 1000 });
      await jest.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toMatchObject({ verdict: "unknown" });
    } finally {
      jest.useRealTimers();
    }
  });
});
