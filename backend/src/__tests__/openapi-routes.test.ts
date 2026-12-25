/**
 * 第 6 輪審查 UA（code review 缺點：文件過期）：OpenAPI 曾只有 7 路徑 vs 實際 87 操作。
 * 本測試靜態掃描各 routes 檔的路由定義（掛載前綴對照 app.ts），
 * 與 docs/technical/api/openapi.yaml 的 path+method 比對，新增/刪除路由未同步文件即失敗。
 * Twurple 動態掛載的 /api/eventsub/* 不在 routes 檔內，文件以註記說明，不在此比對。
 */
import fs from "fs";
import path from "path";

const BACKEND_ROOT = path.resolve(__dirname, "../..");
const OPENAPI = path.resolve(BACKEND_ROOT, "../docs/technical/api/openapi.yaml");

// routes 檔 -> { router 變數名: 掛載前綴 }（對照 app.ts 與 streamer.routes.ts 的子掛載）
const MOUNTS: Record<string, Record<string, string>> = {
  "src/modules/auth/auth.routes.ts": { oauthRouter: "/auth/twitch", apiRouter: "/api/auth" },
  "src/modules/viewer/viewer.routes.ts": { viewerApiRoutes: "/api/viewer" },
  "src/modules/streamer/streamer.routes.ts": { router: "/api/streamer" },
  "src/modules/streamer/streamer-settings.routes.ts": { router: "/api/streamer" },
  "src/modules/streamer/revenue.routes.ts": { router: "/api/streamer/revenue" },
  "src/modules/admin/performance.routes.ts": { router: "/api/admin/performance" },
  "src/modules/admin/token-management.routes.ts": { router: "/api/admin/tokens" },
  "src/modules/admin/health.routes.ts": { healthRoutes: "/api/health" },
  "src/routes/monitoring.routes.ts": { router: "/api/monitoring" },
  "src/modules/extension/extension.routes.ts": { router: "/api/extension" },
  "src/routes/eventsub.routes.ts": { router: "/eventsub" },
  "src/routes/client-error.routes.ts": { clientErrorRoutes: "/api/client-error" },
};

function actualOperations(): Set<string> {
  const ops = new Set<string>(["get /"]); // app.ts 根路由
  for (const [file, vars] of Object.entries(MOUNTS)) {
    const src = fs.readFileSync(path.join(BACKEND_ROOT, file), "utf8");
    const re = /(\w+)\.(get|post|put|patch|delete)\(\s*"([^"]*)"/g;
    for (const m of src.matchAll(re)) {
      const prefix = vars[m[1]];
      if (!prefix) continue; // 非 router 變數（如 cache.get）
      const full = prefix + (m[3] === "/" ? "" : m[3]);
      ops.add(`${m[2]} ${full.replace(/:(\w+)/g, "{$1}")}`);
    }
  }
  return ops;
}

function documentedOperations(): Set<string> {
  const yaml = fs.readFileSync(OPENAPI, "utf8");
  const ops = new Set<string>();
  let currentPath: string | null = null;
  for (const line of yaml.split("\n")) {
    const pathMatch = line.match(/^ {2}(\/\S*):$/);
    if (pathMatch) {
      currentPath = pathMatch[1];
      continue;
    }
    const methodMatch = line.match(/^ {4}(get|post|put|patch|delete):$/);
    if (methodMatch && currentPath) ops.add(`${methodMatch[1]} ${currentPath}`);
    if (/^\S/.test(line)) currentPath = null; // 離開 paths 區塊
  }
  return ops;
}

describe("openapi.yaml 與實際路由一致（UA）", () => {
  it("每個實際路由都已文件化，且文件無不存在的路由", () => {
    const actual = actualOperations();
    const documented = documentedOperations();
    expect([...actual].filter((op) => !documented.has(op))).toEqual([]);
    expect([...documented].filter((op) => !actual.has(op))).toEqual([]);
    expect(actual.size).toBeGreaterThan(80);
  });
});

// 第 6 輪審查 VF：path+method 比對抓不到參數/狀態碼落差，鎖住三處曾寫錯的合約。
describe("openapi.yaml 已知合約細節（VF）", () => {
  const yaml = fs.readFileSync(OPENAPI, "utf8");
  const block = (start: string, end: string) => {
    const s = yaml.indexOf(start);
    const e = yaml.indexOf(end, s);
    expect(s).toBeGreaterThanOrEqual(0);
    expect(e).toBeGreaterThan(s);
    return yaml.slice(s, e);
  };

  it("stream-hourly 文件列出 sessionId/date query 與 400/404", () => {
    const b = block(
      "/api/streamer/{streamerId}/stream-hourly:",
      "/api/streamer/{streamerId}/summary:"
    );
    expect(b).toContain("name: sessionId");
    expect(b).toContain("name: date");
    expect(b).toContain('"400"');
    expect(b).toContain('"404"');
  });

  it("exchange 文件寫 JSON 回傳 token 並列 requestBody code，不寫核發 cookie", () => {
    const b = block("/auth/twitch/exchange:", "/api/auth/socket-token:");
    expect(b).toContain("requestBody:");
    expect(b).toContain("required: [code]");
    expect(b).not.toContain("核發 JWT cookie");
  });

  it("templates POST 文件狀態碼為 201", () => {
    const b = block("/api/streamer/templates:", "/api/streamer/templates/{id}:");
    expect(b).toContain('"201"');
  });
});

// 第 6 輪審查 VL（DOC-4）：path+method 對齊不夠——重複 tag、成功回應只寫
// 「成功」無 schema、$ref 指向不存在的 component 都要擋下。前端/extension
// 在用的寫入端點另要求 requestBody（對照後端 Zod schema 手寫）。
describe("openapi.yaml schema 存在性（VL / DOC-4）", () => {
  const yaml = fs.readFileSync(OPENAPI, "utf8");
  const lines = yaml.split("\n");

  it("頂層 tags 不重複", () => {
    const names = [...yaml.matchAll(/^ {2}- name: (\S+)$/gm)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  it("每個 200/201 回應都有 content schema（重導向 302 除外）", () => {
    const missing: string[] = [];
    let currentPath = "";
    let currentMethod = "";
    for (let i = 0; i < lines.length; i++) {
      const pathMatch = lines[i].match(/^ {2}(\/\S*):$/);
      if (pathMatch) currentPath = pathMatch[1];
      const methodMatch = lines[i].match(/^ {4}(get|post|put|patch|delete):$/);
      if (methodMatch) currentMethod = methodMatch[1];
      if (/^ {8}"(200|201)":$/.test(lines[i])) {
        // 回應區塊到下一個同層狀態碼/method/path 為止，內含 content: 才算有 schema
        let hasContent = false;
        for (let j = i + 1; j < lines.length; j++) {
          if (/^ {8}"\d{3}":$/.test(lines[j]) || /^ {2,4}\S/.test(lines[j])) break;
          if (/^ {10}content:$/.test(lines[j])) hasContent = true;
        }
        if (!hasContent) missing.push(`${currentMethod} ${currentPath}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("所有 $ref 都指向已定義的 component schema", () => {
    const defined = new Set([...yaml.matchAll(/^ {4}(\w+):$/gm)].map((m) => m[1]));
    const refs = new Set([...yaml.matchAll(/#\/components\/schemas\/(\w+)/g)].map((m) => m[1]));
    expect(refs.size).toBeGreaterThan(20);
    expect([...refs].filter((name) => !defined.has(name))).toEqual([]);
  });

  it("前端/extension 在用的寫入端點都有 requestBody", () => {
    const writeOps: Array<[string, string]> = [
      ["post", "/auth/twitch/exchange"],
      ["post", "/api/viewer/consent"],
      ["post", "/api/viewer/listen-channels"],
      ["post", "/api/viewer/dashboard-layout"],
      ["patch", "/api/viewer/pref/status"],
      ["put", "/api/viewer/privacy/settings"],
      ["post", "/api/viewer/privacy/export"],
      ["post", "/api/viewer/privacy/delete-account"],
      ["post", "/api/streamer/settings"],
      ["post", "/api/streamer/templates"],
      ["put", "/api/streamer/templates/{id}"],
      ["post", "/api/extension/heartbeat"],
      ["patch", "/api/admin/tokens/{tokenId}/status"],
    ];
    for (const [method, pathName] of writeOps) {
      const start = yaml.indexOf(`\n  ${pathName}:\n`);
      expect(start).toBeGreaterThanOrEqual(0);
      const rest = yaml.slice(start + 1);
      const methodStart = rest.indexOf(`\n    ${method}:\n`);
      expect(methodStart).toBeGreaterThanOrEqual(0);
      const opBlock = rest.slice(methodStart + 1);
      const nextOp = opBlock.search(/\n {2,4}\S/);
      const blockText = nextOp === -1 ? opBlock : opBlock.slice(0, nextOp);
      expect(blockText).toContain("requestBody:");
    }
  });
});
