/// <reference types="node" />
/**
 * AEO（rescore-2 #50）：打包產物載入煙霧測試。
 *
 * CI 本來就有 build step，這支的價值是檢查產物完整性：以子行程跑
 * 正式 vite build（刪 NODE_ENV/VITEST*，避免 vitest 的
 * NODE_ENV=test 讓 Vite 打出 React 開發版），建置到暫存目錄後驗
 * manifest 引用的 popup/service worker/content script 資產都存在
 * 且非空、loader 跟得到真 chunk、background chunk 含建置時注入的
 * API origin 且不含 localhost。未驗：真 Chrome 載入擴充功能。
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const extensionRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const API_BASE_URL = "https://api.example.com";

interface PackagedManifest {
  manifest_version?: number;
  name?: string;
  version?: string;
  action?: { default_popup?: string };
  background?: { service_worker?: string };
  content_scripts?: { js?: string[]; matches?: string[] }[];
  host_permissions?: string[];
  web_accessible_resources?: { resources?: string[] }[];
}

let outDir = "";
let manifest: PackagedManifest;

async function expectNonEmptyFile(relativePath: string): Promise<string> {
  const absolute = join(outDir, relativePath);
  const info = await stat(absolute);
  expect(info.isFile(), `${relativePath} should be a file`).toBe(true);
  expect(info.size, `${relativePath} should be non-empty`).toBeGreaterThan(0);
  return readFile(absolute, "utf8");
}

/** crx 產出的 loader 只有一行 import，跟著它找到真 chunk 內容。 */
async function readThroughLoader(relativePath: string): Promise<string> {
  const content = await expectNonEmptyFile(relativePath);
  const imported = /from\s*["']([^"']+)["']|import\s*["']([^"']+)["']/.exec(content);
  const specifier = imported?.[1] ?? imported?.[2];
  if (!specifier?.startsWith(".")) return content;
  const chunkPath = join(dirname(relativePath), specifier);
  return expectNonEmptyFile(chunkPath);
}

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "extension-packaged-"));
  const require = createRequire(import.meta.url);
  const viteBin = join(dirname(require.resolve("vite/package.json")), "bin/vite.js");
  const env: NodeJS.ProcessEnv = { ...process.env, VITE_API_BASE_URL: API_BASE_URL };
  delete env.NODE_ENV;
  for (const key of Object.keys(env)) {
    if (key.startsWith("VITEST")) delete env[key];
  }
  await execFileAsync(process.execPath, [viteBin, "build", "--outDir", outDir, "--emptyOutDir"], {
    cwd: extensionRoot,
    env,
    timeout: 230_000,
  });
  manifest = JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8")) as PackagedManifest;
}, 240_000);

afterAll(async () => {
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

describe("packaged extension (AEO)", () => {
  it("produces an MV3 manifest with the backend origin in host_permissions", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe("Twitch Watch Tracker");
    expect(manifest.version).toBeTruthy();
    expect(manifest.host_permissions).toContain(`${API_BASE_URL}/*`);
  });

  it("popup entry exists and every asset it references exists", async () => {
    const popupPath = manifest.action?.default_popup;
    expect(popupPath).toBeTruthy();
    const html = await expectNonEmptyFile(popupPath!);
    expect(html).toContain('id="root"');
    const references = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
      .map((match) => match[1]!)
      .filter((ref) => !/^(https?:|data:|#)/.test(ref));
    expect(references.length).toBeGreaterThan(0);
    for (const ref of references) {
      await expectNonEmptyFile(ref.replace(/^\//, ""));
    }
  });

  it("service worker chunk carries the build-time API origin, not localhost", async () => {
    const workerPath = manifest.background?.service_worker;
    expect(workerPath).toBeTruthy();
    const chunk = await readThroughLoader(workerPath!);
    expect(chunk).toContain(API_BASE_URL);
    expect(chunk).not.toContain("localhost:3000");
    expect(chunk).not.toContain("localhost:4000");
  });

  it("content script chunks and web-accessible resources exist", async () => {
    const scripts = (manifest.content_scripts ?? []).flatMap((entry) => entry.js ?? []);
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      const chunk = await readThroughLoader(script);
      expect(chunk.length).toBeGreaterThan(0);
    }
    const resources = (manifest.web_accessible_resources ?? []).flatMap(
      (entry) => entry.resources ?? []
    );
    for (const resource of resources) {
      if (!resource.includes("*")) await expectNonEmptyFile(resource);
    }
  });
});
