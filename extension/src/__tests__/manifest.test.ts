/**
 * Manifest coverage tests（第 6 輪審查 DH）。
 *
 * onInstalled 重新注入要對 content_scripts.matches 的分頁 tabs.query + executeScript，
 * 所以每個 matches pattern 都必須明列在 host_permissions，dashboard 也不例外。
 */
import { describe, expect, it } from "vitest";

import { createManifest } from "../../manifest.config";

interface ManifestShape {
  host_permissions?: string[];
  permissions?: string[];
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
        "https://twitch-monitoring-and-statistics-system.vercel.app/*",
        "https://api.example.com/*",
      ])
    );
    expect(manifest.permissions).toContain("scripting");
  });

  it("only trusts localhost in development builds", () => {
    expect(build(false).host_permissions).not.toContain("http://localhost:3000/*");
    expect(build(true).host_permissions).toContain("http://localhost:3000/*");
  });
});
