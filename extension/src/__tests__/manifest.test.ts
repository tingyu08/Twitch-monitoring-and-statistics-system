/**
 * Manifest coverage tests（第 6 輪審查 DH）。
 *
 * onInstalled 重新注入要對 content_scripts.matches 的分頁 tabs.query + executeScript，
 * 所以每個 matches pattern 都必須明列在 host_permissions，dashboard 也不例外。
 */
import { describe, expect, it } from "vitest";

import { createManifest } from "../../manifest.config";
import extensionPackageJson from "../../package.json";
import indexHtml from "../../index.html?raw";

interface ManifestShape {
  name?: string;
  version?: string;
  host_permissions?: string[];
  permissions?: string[];
  minimum_chrome_version?: string;
  content_scripts?: { matches?: string[] }[];
}

function build(isDevelopment: boolean): ManifestShape {
  return createManifest("https://api.example.com/base", isDevelopment) as unknown as ManifestShape;
}

describe("manifest host_permissions (DH)", () => {
  it.each([
    ["production", false],
    ["development", true],
  ])("covers every content script match in %s builds", (_label, isDevelopment) => {
    const manifest = build(isDevelopment);
    const matches = (manifest.content_scripts ?? []).flatMap((entry) => entry.matches ?? []);

    expect(matches.length).toBeGreaterThan(0);
    for (const pattern of matches) {
      expect(manifest.host_permissions).toContain(pattern);
    }
  });

  it("includes the dashboard origins and the backend origin", () => {
    const manifest = build(false);
    expect(manifest.host_permissions).toEqual(
      expect.arrayContaining([
        "https://twitch-monitoring-and-statistics-sy.vercel.app/*",
        "https://api.example.com/*",
      ])
    );
    expect(manifest.permissions).toContain("scripting");
  });

  // 第 6 輪審查 DT：不信任非 README 列出的第二個 vercel 網域
  it("does not trust the unlisted ...-system.vercel.app domain", () => {
    for (const isDev of [false, true]) {
      const manifest = build(isDev);
      const all = [
        ...(manifest.host_permissions ?? []),
        ...(manifest.content_scripts ?? []).flatMap((cs) => cs.matches ?? []),
      ];
      expect(all.some((p) => p.includes("statistics-system.vercel.app"))).toBe(false);
    }
  });

  // 第 6 輪審查 LJ：AbortSignal.timeout 需 Chrome 103+（LE）
  it("requires Chrome 103+ for AbortSignal.timeout", () => {
    expect(build(false).minimum_chrome_version).toBe("103");
    expect(build(true).minimum_chrome_version).toBe("103");
  });

  // 第 6 輪審查 VR（SEC-8）：只注入 www 頻道頁（心跳目標），
  // 不涵蓋登入頁等其他 *.twitch.tv 子網域。
  it("only matches www.twitch.tv, not all twitch subdomains (VR)", () => {
    for (const isDev of [false, true]) {
      const manifest = build(isDev);
      const all = [
        ...(manifest.host_permissions ?? []),
        ...(manifest.content_scripts ?? []).flatMap((cs) => cs.matches ?? []),
      ];
      expect(all).toContain("https://www.twitch.tv/*");
      expect(all.some((p) => p.includes("*.twitch.tv"))).toBe(false);
      expect(all.some((p) => p.startsWith("*://"))).toBe(false);
    }
  });

  it("only trusts localhost in development builds", () => {
    expect(build(false).host_permissions).not.toContain("http://localhost:3000/*");
    expect(build(true).host_permissions).toContain("http://localhost:3000/*");
  });
  // 第 6 輪審查 AEI（rescore-2 #8）：名稱/版本單一來源在 manifest.config，
  // 字面值斷言防打錯；package.json 不得再出現 version（第二來源）；
  // popup title 必須與 manifest 名稱一致。popup footer 讀
  // chrome.runtime.getManifest().version，不另寫版號。
  it("keeps name/version single-sourced in the manifest (AEI)", () => {
    for (const isDev of [false, true]) {
      const manifest = build(isDev);
      expect(manifest.name).toBe("Twitch Watch Tracker");
      expect(manifest.version).toBe("1.0.0");
    }
    expect(extensionPackageJson).not.toHaveProperty("version");
    expect(indexHtml).toContain("<title>Twitch Watch Tracker</title>");
  });
});
