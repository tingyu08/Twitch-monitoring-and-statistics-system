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
