/**
 * 第 6 輪審查 AAV：next/image 白名單（image-hosts.js）與實際圖片來源對照。
 * 用 Next 自己的 hasRemoteMatch 驗（手寫 matcher 等於拿自己的理解驗自己；
 * Next 升版搬路徑時此測試直接紅，不會假綠）。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { buildAvatarUrl } from "../../app/[locale]/dashboard/viewer/viewerDashboard.helpers";

type RemotePattern = {
  protocol?: string;
  hostname: string;
  pathname?: string;
  search?: string;
};

const { remotePatterns } = require("../../../image-hosts.js") as {
  remotePatterns: RemotePattern[];
};
const { hasRemoteMatch } = require("next/dist/shared/lib/match-remote-pattern") as {
  hasRemoteMatch: (domains: string[], patterns: RemotePattern[], url: URL) => boolean;
};

const matches = (url: string) => hasRemoteMatch([], remotePatterns, new URL(url));

// 正向樣本：每筆註明出處，形狀比照 Helix 實際回傳（id 段為示意值）。
const POSITIVE_SAMPLES: Array<{ source: string; url: string }> = [
  {
    // profile_image_url（repo e2e/seed fixture 同形狀）
    source: "avatar jtv_user_pictures",
    url: "https://static-cdn.jtvnw.net/jtv_user_pictures/abc-profile_image-300x300.png",
  },
  {
    // 無自訂頭像的預設圖（repo e2e fixture）
    source: "avatar user-default-pictures-uv",
    url: "https://static-cdn.jtvnw.net/user-default-pictures-uv/placeholder.png",
  },
  {
    // box_art_url（Twitch Get Games 文件範例，{width}x{height} 已代入）
    source: "box art ttv-boxart",
    url: "https://static-cdn.jtvnw.net/ttv-boxart/509658-52x72.jpg",
  },
  {
    // videos thumbnail_url 常態（cf_vods）
    source: "video thumbnail cf_vods",
    url: "https://static-cdn.jtvnw.net/cf_vods/abc/login_123_456//thumb/thumb0-320x180.jpg",
  },
  {
    // videos thumbnail_url 處理中占位圖（commit 28487de6 加入此 host 的原因）
    source: "video thumbnail vod-secure placeholder",
    url: "https://vod-secure.twitch.tv/_404/404_processing_320x180.png",
  },
  {
    // clips thumbnail_url 現行格式
    source: "clip thumbnail clips-media-assets2",
    url: "https://clips-media-assets2.twitch.tv/abc123/AT-cm%7Cabc123-preview-320x180.jpg",
  },
  {
    // clips thumbnail_url 舊格式（Twitch 官方 Get Clips 文件範例原文）
    source: "clip thumbnail clips-media-assets (official docs example)",
    url: "https://clips-media-assets.twitch.tv/157589949-preview-480x272.jpg",
  },
  {
    // 後端 viewer.service fallback 字面量（帶 size=150）
    source: "ui-avatars backend fallback",
    url: "https://ui-avatars.com/api/?name=Chan&background=6366f1&color=fff&size=150",
  },
];

const NEGATIVE_SAMPLES: Array<{ source: string; url: string }> = [
  { source: "ui-avatars 非 /api/ 路徑", url: "https://ui-avatars.com/other?name=Chan" },
  { source: "ui-avatars /api 無尾斜線", url: "https://ui-avatars.com/api?name=Chan" },
  { source: "http 非 https", url: "http://static-cdn.jtvnw.net/jtv_user_pictures/a.png" },
  {
    source: "hostname 後綴偽裝",
    url: "https://static-cdn.jtvnw.net.evil.com/jtv_user_pictures/a.png",
  },
  { source: "未知的 clips host 編號", url: "https://clips-media-assets3.twitch.tv/a.jpg" },
  { source: "twitch.tv 本體非圖片 host", url: "https://www.twitch.tv/videos/1" },
];

describe("image-hosts remotePatterns (AAV)", () => {
  it.each(POSITIVE_SAMPLES)("allows $source", ({ url }) => {
    expect(matches(url)).toBe(true);
  });

  it.each(NEGATIVE_SAMPLES)("rejects $source", ({ url }) => {
    expect(matches(url)).toBe(false);
  });

  it("frontend buildAvatarUrl fallback output is allowed (real output, CJK name)", () => {
    const url = buildAvatarUrl({ avatarUrl: "", displayName: "測試頻道" });
    expect(url).toContain("format=png");
    expect(matches(url)).toBe(true);
  });

  it("every pattern is hit by at least one positive sample (no stale hosts)", () => {
    const sampleUrls = [
      ...POSITIVE_SAMPLES.map((s) => s.url),
      buildAvatarUrl({ avatarUrl: "", displayName: "Chan" }),
    ];
    for (const pattern of remotePatterns) {
      const hit = sampleUrls.some((url) => hasRemoteMatch([], [pattern], new URL(url)));
      expect({ hostname: pattern.hostname, hit }).toEqual({
        hostname: pattern.hostname,
        hit: true,
      });
    }
  });

  it("no wildcard hostname, https only, no search constraint", () => {
    for (const pattern of remotePatterns) {
      expect(pattern.hostname).not.toContain("*");
      expect(pattern.protocol).toBe("https");
      // search: "" 會擋掉所有帶 query 的 ui-avatars fallback
      expect(pattern).not.toHaveProperty("search");
    }
    expect(new Set(remotePatterns.map((p) => p.hostname)).size).toBe(remotePatterns.length);
  });

  it("next.config.mjs wires image-hosts.js and does not inline patterns or domains", () => {
    const config = readFileSync(path.join(__dirname, "../../../next.config.mjs"), "utf8");
    expect(config).toContain('import imageHosts from "./image-hosts.js"');
    expect(config).toMatch(/images:\s*\{\s*remotePatterns:\s*imageHosts\.remotePatterns,?\s*\}/);
    expect(config).not.toMatch(/\bdomains\s*:/);
    // 內嵌清單的 hostname 字面量不得出現在 config（只准在 image-hosts.js）
    for (const pattern of remotePatterns) {
      expect(config).not.toContain(pattern.hostname);
    }
  });

  it("next/image usage files are exactly the inventoried set (new usage must re-inventory)", () => {
    const srcDir = path.join(__dirname, "../..");
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__" && entry.name !== "__mocks__") {
            walk(path.join(dir, entry.name));
          }
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          const file = path.join(dir, entry.name);
          if (readFileSync(file, "utf8").includes('from "next/image"')) {
            found.push(path.relative(srcDir, file));
          }
        }
      }
    };
    walk(srcDir);
    expect(found.sort()).toEqual(
      [
        // AAZ：AAL 拆分後 avatar Image 移至 StreamerProfileHeader，
        // 同一 avatarUrl 來源，盤點清單同步更新（main 整合殘留）。
        "app/[locale]/dashboard/streamer/StreamerProfileHeader.tsx",
        "app/[locale]/dashboard/streamer/videos/ClipCards.tsx",
        "app/[locale]/dashboard/streamer/videos/VideoCards.tsx",
        "app/[locale]/dashboard/viewer/ViewerChannelCard.tsx",
        "app/[locale]/dashboard/viewer/ViewerUserHeader.tsx",
        "app/[locale]/dashboard/viewer/[channelId]/ChannelProfileHeader.tsx",
        "features/streamer-dashboard/components/GameCategoryField.tsx",
        "features/viewer-dashboard/components/ChannelVideosSection.tsx",
        "features/viewer-settings/components/ProfileSection.tsx",
      ].sort()
    );
  });
});
