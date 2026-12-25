// 第 6 輪審查 ABA：未知圖片 host warn（AAV 殘餘）。
// 後端已知清單與 frontend/image-hosts.js 白名單的一致性也在此鎖住。

jest.mock("../logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import path from "path";
import { logger } from "../logger";
import { createImageHostWarner, TWITCH_IMAGE_HOSTS } from "../image-host-warn";

const warnMock = logger.warn as jest.Mock;

describe("createImageHostWarner (ABA)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([...TWITCH_IMAGE_HOSTS])("known host %s over https does not warn", (host) => {
    const warn = createImageHostWarner(() => 0);
    warn("avatar", `https://${host}/some/path.png?sig=secret`);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it("unknown host warns once with kind and origin only, no path/query/credentials", () => {
    const warn = createImageHostWarner(() => 0);
    warn("clipThumbnail", "https://user:pass@new-cdn.example.com/abc/preview.jpg?sig=secret");
    expect(warnMock).toHaveBeenCalledTimes(1);
    const [category, message, detail] = warnMock.mock.calls[0];
    expect(category).toBe("ImageHost");
    expect(message).toContain("frontend/image-hosts.js");
    expect(detail).toBe("kind=clipThumbnail origin=https://new-cdn.example.com");
  });

  it("known host over http still warns (whitelist is https only)", () => {
    const warn = createImageHostWarner(() => 0);
    warn("avatar", "http://static-cdn.jtvnw.net/jtv_user_pictures/a.png");
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock.mock.calls[0][2]).toBe("kind=avatar origin=http://static-cdn.jtvnw.net");
  });

  it("throttles same kind+origin for 24h and reports suppressed count", () => {
    let now = 0;
    const warn = createImageHostWarner(() => now);
    warn("videoThumbnail", "https://new.example.com/a.jpg");
    warn("videoThumbnail", "https://new.example.com/b.jpg");
    now += 24 * 60 * 60 * 1000 - 1;
    warn("videoThumbnail", "https://new.example.com/c.jpg");
    expect(warnMock).toHaveBeenCalledTimes(1);

    now += 1;
    warn("videoThumbnail", "https://new.example.com/d.jpg");
    expect(warnMock).toHaveBeenCalledTimes(2);
    expect(warnMock.mock.calls[1][1]).toContain("suppressed 2 similar warnings");
  });

  it("different kind or origin warns separately", () => {
    const warn = createImageHostWarner(() => 0);
    warn("avatar", "https://new.example.com/a.png");
    warn("boxArt", "https://new.example.com/a.png");
    warn("avatar", "https://other.example.com/a.png");
    expect(warnMock).toHaveBeenCalledTimes(3);
  });

  it("empty and non-string values are skipped without throwing", () => {
    const warn = createImageHostWarner(() => 0);
    expect(() => {
      warn("avatar", "");
      warn("avatar", null);
      warn("avatar", undefined);
      warn("avatar", 42);
      warn("avatar", { url: "https://new.example.com/a.png" });
    }).not.toThrow();
    expect(warnMock).not.toHaveBeenCalled();
  });

  it("unparseable URL warns throttled without echoing the raw string", () => {
    const warn = createImageHostWarner(() => 0);
    warn("avatar", "not a url with secret-token");
    warn("avatar", "also not a url");
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock.mock.calls[0][2]).toBe("kind=avatar origin=unparseable");
    expect(JSON.stringify(warnMock.mock.calls)).not.toContain("secret-token");
  });

  it("keys beyond the cap share one overflow warner (bounds memory and log volume)", () => {
    const warn = createImageHostWarner(() => 0);
    for (let i = 0; i < 25; i += 1) {
      warn("avatar", `https://host-${i}.example.com/a.png`);
    }
    // 前 20 個各自一筆，第 21 個起共用 overflow 只記第一筆
    expect(warnMock).toHaveBeenCalledTimes(21);
  });

  it("never throws even if the logger throws", () => {
    warnMock.mockImplementationOnce(() => {
      throw new Error("logger down");
    });
    const warn = createImageHostWarner(() => 0);
    expect(() => warn("avatar", "https://new.example.com/a.png")).not.toThrow();
  });
});

describe("backend known hosts mirror frontend/image-hosts.js (ABA)", () => {
  it("frontend whitelist minus ui-avatars equals the backend host set expanded", () => {
    const repoRoot = path.resolve(__dirname, "../../../..");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { remotePatterns } = require(path.join(repoRoot, "frontend/image-hosts.js")) as {
      remotePatterns: Array<Record<string, unknown>>;
    };

    const uiAvatars = remotePatterns.filter((p) => p.hostname === "ui-avatars.com");
    expect(uiAvatars).toEqual([
      { protocol: "https", hostname: "ui-avatars.com", pathname: "/api/" },
    ]);

    const twitchPatterns = remotePatterns
      .filter((p) => p.hostname !== "ui-avatars.com")
      .map((p) => JSON.stringify(p))
      .sort();
    const expected = [...TWITCH_IMAGE_HOSTS]
      .map((hostname) => JSON.stringify({ protocol: "https", hostname, pathname: "/**" }))
      .sort();
    // 前端新增 host、改 protocol、收緊 pathname、加 port/search/萬用字元，
    // 或後端鏡像漏改，這裡都會紅。
    expect(twitchPatterns).toEqual(expected);
  });
});
