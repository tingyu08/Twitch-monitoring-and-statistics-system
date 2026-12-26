/**
 * OpenAPI 曾只有 7 路徑 vs 實際 87 操作。
 * 本測試靜態掃描各 routes 檔的路由定義（掛載前綴對照 app.ts），
 * 與 docs/technical/api/openapi.yaml 的 path+method 比對，新增/刪除路由未同步文件即失敗。
 * Twurple 動態掛載的 /api/eventsub/* 不在 routes 檔內，文件以註記說明，不在此比對。
 */
import fs from "fs";
import path from "path";

import {
  auditErrorResponses,
  ERROR_RESPONSE_COMPONENTS,
  listErrorResponses,
} from "../../test-helpers/openapi-error-audit";
import { loadOpenApi, responseSchema } from "../../test-helpers/openapi-schema";
import type { OpenApiDoc } from "../../test-helpers/openapi-schema";

const BACKEND_ROOT = path.resolve(__dirname, "../..");
const OPENAPI = path.resolve(BACKEND_ROOT, "../docs/technical/api/openapi.yaml");

// routes 檔 -> { router 變數名: 掛載前綴 }（對照 app.ts 與 streamer.routes.ts 的子掛載）
const MOUNTS: Record<string, Record<string, string>> = {
  "src/modules/auth/auth.routes.ts": { oauthRouter: "/auth/twitch", apiRouter: "/api/auth" },
  "src/modules/viewer/viewer.routes.ts": { viewerApiRoutes: "/api/viewer" },
  "src/modules/streamer/streamer.routes.ts": { router: "/api/streamer" },
  "src/modules/streamer/streamer-settings.routes.ts": { router: "/api/streamer" },
  "src/modules/streamer/revenue.routes.ts": { router: "/api/streamer/revenue" },
  "src/modules/admin/performance.routes.ts": {
    router: "/api/admin/performance",
    monitoringCompatRouter: "/api/monitoring",
  },
  "src/modules/admin/token-management.routes.ts": { router: "/api/admin/tokens" },
  "src/modules/admin/health.routes.ts": { healthRoutes: "/api/health" },
  "src/modules/extension/extension.routes.ts": { router: "/api/extension" },
  "src/routes/eventsub.routes.ts": { router: "/eventsub" },
  "src/routes/client-error.routes.ts": { clientErrorRoutes: "/api/client-error" },
  "src/routes/csp-report.routes.ts": { cspReportRoutes: "/api/csp-report" },
};

function actualOperations(): Set<string> {
  const ops = new Set<string>(["get /"]); // app.ts 根路由
  for (const [file, vars] of Object.entries(MOUNTS)) {
    const src = fs.readFileSync(path.join(BACKEND_ROOT, file), "utf8");
    const re = /(\w+)\.(get|post|put|patch|delete)\(\s*"([^"]*)"/g;
    for (const m of src.matchAll(re)) {
      const prefix = vars[m[1]!];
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
      currentPath = pathMatch[1] ?? null;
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

// path+method 比對抓不到參數/狀態碼落差，鎖住三處曾寫錯的合約。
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

// path+method 對齊不夠——重複 tag、成功回應只寫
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
      const pathMatch = lines[i]!.match(/^ {2}(\/\S*):$/);
      if (pathMatch) currentPath = pathMatch[1] ?? "";
      const methodMatch = lines[i]!.match(/^ {4}(get|post|put|patch|delete):$/);
      if (methodMatch) currentMethod = methodMatch[1] ?? "";
      if (/^ {8}"(200|201)":$/.test(lines[i]!)) {
        // 回應區塊到下一個同層狀態碼/method/path 為止，內含 content: 才算有 schema
        let hasContent = false;
        for (let j = i + 1; j < lines.length; j++) {
          if (/^ {8}"\d{3}":$/.test(lines[j]!) || /^ {2,4}\S/.test(lines[j]!)) break;
          if (/^ {10}content:$/.test(lines[j]!)) hasContent = true;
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

// YE 補 handler 專屬狀態碼文件化，YJ 根治無 body schema，
// YV 補齊 殘餘 26 筆（settings/templates/games、revenue 五 GET、
// admin tokens）：錯誤回應一律 $ref components/responses 共用元件
// （271 個，含 YV 新增 BadGateway 502、ZM 新增 top-supporters 504、
// ZO 新增 strict 驗證 400 九筆、ZP 新增 86 操作 500：72
// InternalError + 12 AdminInternalError），形狀非 Error 的 8 處
// inline 特殊（雙向鎖 schema；token 管理 404 僅 AdminErrorResponse，
// 400 已於 ZI 刪不可達 handler 備援分支後改 $ref BadRequest；
// revenue export 400 為 anyOf 兩形狀，ZP 加 health/detailed
// 與 revenue export 500）。稽核邏輯在
// test-helpers/openapi-error-audit.ts（純函式，下方合成文件變異
// 測試鎖其本身不假綠）；本檔另鎖真文件數量下限、YE+YV 非 401
// 清單不被刪與原始碼 500 形狀集合。
const INLINE_EXCEPTIONS = {
  "get /api/health 503": { $ref: "#/components/schemas/HealthUnhealthyResponse" },
  "get /api/admin/performance/health 503": {
    anyOf: [
      { $ref: "#/components/schemas/PerformanceHealthResponse" },
      { $ref: "#/components/schemas/Error" },
    ],
  },
  "post /api/admin/performance/reset 403": {
    anyOf: [
      { $ref: "#/components/schemas/Error" },
      { $ref: "#/components/schemas/AdminErrorResponse" },
    ],
  },
  // 未知參數 VALIDATION_ERROR 帶 details 走 Error，PDF 超限
  // suggestion 走 RevenueExportErrorResponse，anyOf 兩形狀。
  "get /api/streamer/revenue/export 400": {
    anyOf: [
      { $ref: "#/components/schemas/Error" },
      { $ref: "#/components/schemas/RevenueExportErrorResponse" },
    ],
  },
  // token 管理 404 僅 AdminErrorResponse（400 為驗證層
  // Error 形狀，走共用 BadRequest，不再 inline）。
  "post /api/admin/tokens/{tokenId}/validate 404": {
    $ref: "#/components/schemas/AdminErrorResponse",
  },
  "patch /api/admin/tokens/{tokenId}/status 404": {
    $ref: "#/components/schemas/AdminErrorResponse",
  },
  // health/detailed handler 形狀與 Error anyOf；revenue export
  // 500 為 Error/RevenueExportErrorResponse anyOf（PDF 失敗帶
  // suggestion、CSV 一般形狀；與 ZO 400 同形，suggestion 必填
  // 使同帶 details 兩分支皆紅）。
  "get /api/health/detailed 500": {
    anyOf: [
      { $ref: "#/components/schemas/DetailedHealthErrorResponse" },
      { $ref: "#/components/schemas/Error" },
    ],
  },
  "get /api/streamer/revenue/export 500": {
    anyOf: [
      { $ref: "#/components/schemas/Error" },
      { $ref: "#/components/schemas/RevenueExportErrorResponse" },
    ],
  },
};

describe("openapi.yaml 錯誤回應共用元件（YJ）", () => {
  const doc = loadOpenApi();

  it("全部 4xx/5xx 恰為共用 $ref 或明列 inline 特殊，無 body schema 歸零", () => {
    expect(auditErrorResponses(doc, { inlineExceptions: INLINE_EXCEPTIONS })).toEqual([]);
    const entries = listErrorResponses(doc);
    expect(entries.length).toBeGreaterThanOrEqual(279);
    expect(entries.filter((e) => e.status === "401").length).toBeGreaterThanOrEqual(73);
    // 86 操作全有 500（72 InternalError + 12 AdminInternalError
    // + 2 inline），完整性由稽核逐操作鎖，此處鎖數量不被整批刪。
    expect(entries.filter((e) => e.status === "500").length).toBeGreaterThanOrEqual(86);
    expect(entries.filter((e) => e.component !== null).length).toBeGreaterThanOrEqual(271);
    expect(Object.keys(doc.responses).sort()).toEqual(
      [...Object.values(ERROR_RESPONSE_COMPONENTS), "AdminInternalError"].sort()
    );
  });

  it("YE+YV+ZD+ZM+ZO+AET handler 專屬非 401 狀態碼清單只增不減（124 個全受刪除保護）", () => {
    const documented = new Set(
      listErrorResponses(doc).map((e) => `${e.method} ${e.pathName} ${e.status}`)
    );
    const required = [
      "get /auth/twitch/callback 400",
      "get /auth/twitch/callback 403",
      "post /api/viewer/consent 400",
      "post /api/viewer/consent 403",
      "get /api/viewer/channels 403",
      "get /api/viewer/stats/{channelId} 400",
      "get /api/viewer/stats/{channelId} 403",
      "get /api/viewer/stats/{channelId} 404",
      "post /auth/twitch/exchange 400",
      "post /auth/twitch/exchange 403",
      "post /auth/twitch/exchange 409",
      "post /auth/twitch/exchange 504",
      "get /api/viewer/channel-detail/{channelId} 404",
      "get /api/viewer/channel-detail/{channelId} 503",
      "get /api/viewer/channel-detail/{channelId} 504",
      "patch /api/viewer/pref/status 400",
      "post /api/viewer/pref/opt-all 400",
      "get /api/viewer/privacy/export/{jobId}/download 400",
      "get /api/viewer/privacy/export/{jobId}/download 403",
      "get /api/viewer/privacy/export/{jobId}/download 404",
      "get /api/viewer/privacy/export/{jobId}/download 410",
      "get /api/streamer/settings 403",
      "get /api/streamer/settings 404",
      "post /api/streamer/settings 403",
      "get /api/streamer/revenue/overview 504",
      "get /api/streamer/revenue/export 400",
      "post /api/streamer/revenue/sync 403",
      "post /api/streamer/revenue/sync 504",
      "post /api/streamer/revenue/sync 507",
      "get /api/streamer/{streamerId}/videos 404",
      "get /api/streamer/{streamerId}/clips 404",
      "get /api/streamer/{streamerId}/stream-hourly 400",
      "get /api/streamer/{streamerId}/stream-hourly 404",
      "post /api/extension/heartbeat 400",
      "post /api/extension/heartbeat 503",
      "get /api/health 503",
      "post /api/client-error 400",
      "post /api/client-error 413",
      "post /api/client-error 415",
      "post /api/client-error 429",
      "get /api/admin/performance/health 503",
      "post /api/admin/performance/reset 403",
      // YV 補齊 26 筆
      "post /api/streamer/settings 400",
      "get /api/streamer/templates 403",
      "post /api/streamer/templates 400",
      "post /api/streamer/templates 403",
      "put /api/streamer/templates/{id} 400",
      "put /api/streamer/templates/{id} 403",
      "put /api/streamer/templates/{id} 404",
      "delete /api/streamer/templates/{id} 403",
      "delete /api/streamer/templates/{id} 404",
      "get /api/streamer/games/search 400",
      "get /api/streamer/games/search 502",
      "get /api/streamer/revenue/overview 403",
      "get /api/streamer/revenue/subscriptions 400",
      "get /api/streamer/revenue/subscriptions 403",
      "get /api/streamer/revenue/subscriptions 504",
      "get /api/streamer/revenue/bits 400",
      "get /api/streamer/revenue/bits 403",
      "get /api/streamer/revenue/bits 504",
      "get /api/streamer/revenue/top-supporters 400",
      "get /api/streamer/revenue/top-supporters 403",
      "get /api/streamer/revenue/top-supporters 504", // ZM
      "get /api/streamer/revenue/export 403",
      "get /api/streamer/revenue/export 504",
      "post /api/admin/tokens/{tokenId}/validate 400",
      "post /api/admin/tokens/{tokenId}/validate 404",
      "patch /api/admin/tokens/{tokenId}/status 400",
      "patch /api/admin/tokens/{tokenId}/status 404",
      // ZD 補齊 42 筆（viewer 23、streamer/me 12、公開 streamer 7）
      "get /api/viewer/channel-detail/{channelId} 400",
      "get /api/viewer/channel-detail/{channelId} 403",
      "get /api/viewer/{viewerId}/channels/{channelId}/message-stats 400",
      "get /api/viewer/{viewerId}/channels/{channelId}/message-stats 403",
      "get /api/viewer/{viewerId}/channels/{channelId}/message-stats 404",
      "get /api/viewer/{viewerId}/channels/{channelId}/lifetime-stats 400",
      "get /api/viewer/{viewerId}/channels/{channelId}/lifetime-stats 403",
      "get /api/viewer/{viewerId}/channels/{channelId}/lifetime-stats 404",
      "post /api/viewer/listen-channels 400",
      "post /api/viewer/dashboard-layout 400",
      "post /api/viewer/dashboard-layout 404",
      "get /api/viewer/dashboard-layout/{channelId} 400",
      "delete /api/viewer/dashboard-layout/{channelId} 400",
      "put /api/viewer/privacy/settings 400",
      "delete /api/viewer/privacy/messages 400",
      "delete /api/viewer/privacy/messages/{channelId} 400",
      "post /api/viewer/privacy/export 400",
      "post /api/viewer/privacy/export 503",
      "get /api/viewer/privacy/export/{jobId} 400",
      "get /api/viewer/privacy/export/{jobId} 403",
      "get /api/viewer/privacy/export/{jobId} 404",
      "post /api/viewer/privacy/delete-account 400",
      "post /api/viewer/privacy/cancel-deletion 400",
      "get /api/streamer/me/summary 400",
      "get /api/streamer/me/summary 403",
      "get /api/streamer/me/time-series 400",
      "get /api/streamer/me/time-series 403",
      "get /api/streamer/me/heatmap 400",
      "get /api/streamer/me/heatmap 403",
      "get /api/streamer/me/subscription-trend 400",
      "get /api/streamer/me/subscription-trend 403",
      "get /api/streamer/me/game-stats 400",
      "get /api/streamer/me/game-stats 403",
      "get /api/streamer/me/videos 403",
      "get /api/streamer/me/clips 403",
      "get /api/streamer/{streamerId}/videos 400",
      "get /api/streamer/{streamerId}/clips 400",
      "get /api/streamer/{streamerId}/game-stats 400",
      "get /api/streamer/{streamerId}/game-stats 404",
      "get /api/streamer/{streamerId}/viewer-trends 400",
      "get /api/streamer/{streamerId}/viewer-trends 404",
      "get /api/streamer/{streamerId}/summary 400",
      // ZO 補齊 strict 驗證 400 九筆（ZK 交接）
      "get /api/streamer/me/videos 400",
      "get /api/streamer/me/clips 400",
      "delete /api/streamer/templates/{id} 400",
      "post /api/streamer/revenue/sync 400",
      "get /api/admin/performance/queues/failed 400",
      "post /api/admin/performance/reset 400",
      "post /api/admin/tokens/validate-all 400",
      "post /api/admin/tokens/recover-invalid 400",
      "post /api/monitoring/reset 400",
      // Twitch 上游 429/502
      "get /api/streamer/settings 429",
      "get /api/streamer/settings 502",
      "post /api/streamer/settings 429",
      "post /api/streamer/settings 502",
    ];
    expect(required).toHaveLength(124);
    expect(required.filter((key) => !documented.has(key))).toEqual([]);
    for (const key of required) {
      const [method, pathName, status] = key.split(" ");
      expect(responseSchema(doc, method!, pathName!, Number(status))).toBeTruthy();
    }
  });

  // strict query/body 操作的「錯誤回應：」段必須明說未知/任何參數
  // 回 VALIDATION_ERROR。auditDescriptionSegment 只比對狀態碼數字，
  // 刪掉 VALIDATION_ERROR 或未知參數措辭照樣綠，故另鎖文字；刻意
  // 豁免 strict 者（listen-channels/heartbeat/client-error/exchange
  // 非 strict、公開 videos/clips、只驗 params 的讀取端點）反向斷言
  // 不得宣稱未知參數會被擋。
  it("strict 操作 400 說明含 VALIDATION_ERROR 與未知/任何參數，豁免者不宣稱（ZO）", () => {
    const segmentOf = (method: string, pathName: string): string => {
      const op = doc.paths[pathName]?.[method] as Record<string, unknown> | undefined;
      const description = typeof op?.description === "string" ? op.description : "";
      const at = description.lastIndexOf("錯誤回應：");
      return at >= 0 ? description.slice(at) : "";
    };
    const strictOps: Array<[string, string]> = [
      ["post", "/api/viewer/consent"],
      ["get", "/api/viewer/stats/{channelId}"],
      ["get", "/api/viewer/channel-detail/{channelId}"],
      ["get", "/api/viewer/{viewerId}/channels/{channelId}/message-stats"],
      ["post", "/api/viewer/dashboard-layout"],
      ["delete", "/api/viewer/dashboard-layout/{channelId}"],
      ["patch", "/api/viewer/pref/status"],
      ["post", "/api/viewer/pref/opt-all"],
      ["put", "/api/viewer/privacy/settings"],
      ["delete", "/api/viewer/privacy/messages"],
      ["delete", "/api/viewer/privacy/messages/{channelId}"],
      ["post", "/api/viewer/privacy/export"],
      ["post", "/api/viewer/privacy/delete-account"],
      ["post", "/api/viewer/privacy/cancel-deletion"],
      ["get", "/api/streamer/me/summary"],
      ["get", "/api/streamer/me/time-series"],
      ["get", "/api/streamer/me/heatmap"],
      ["get", "/api/streamer/me/subscription-trend"],
      ["get", "/api/streamer/me/game-stats"],
      ["get", "/api/streamer/me/videos"],
      ["get", "/api/streamer/me/clips"],
      ["post", "/api/streamer/settings"],
      ["post", "/api/streamer/templates"],
      ["put", "/api/streamer/templates/{id}"],
      ["delete", "/api/streamer/templates/{id}"],
      ["get", "/api/streamer/games/search"],
      ["get", "/api/streamer/revenue/subscriptions"],
      ["get", "/api/streamer/revenue/bits"],
      ["get", "/api/streamer/revenue/top-supporters"],
      ["get", "/api/streamer/revenue/export"],
      ["post", "/api/streamer/revenue/sync"],
      ["get", "/api/streamer/{streamerId}/game-stats"],
      ["get", "/api/streamer/{streamerId}/viewer-trends"],
      ["get", "/api/streamer/{streamerId}/stream-hourly"],
      ["get", "/api/streamer/{streamerId}/summary"],
      ["get", "/api/admin/performance/queues/failed"],
      ["post", "/api/admin/performance/reset"],
      ["post", "/api/admin/tokens/validate-all"],
      ["post", "/api/admin/tokens/recover-invalid"],
      ["post", "/api/admin/tokens/{tokenId}/validate"],
      ["patch", "/api/admin/tokens/{tokenId}/status"],
      ["post", "/api/monitoring/reset"],
    ];
    expect(strictOps).toHaveLength(42);
    for (const [method, pathName] of strictOps) {
      const segment = segmentOf(method, pathName);
      expect(segment).toContain("400");
      expect(segment).toContain("VALIDATION_ERROR");
      expect(segment.includes("未知") || segment.includes("任何")).toBe(true);
    }
    const exemptOps: Array<[string, string]> = [
      ["post", "/api/viewer/listen-channels"],
      ["post", "/api/extension/heartbeat"],
      ["post", "/api/client-error"],
      ["post", "/auth/twitch/exchange"],
      ["get", "/api/streamer/{streamerId}/videos"],
      ["get", "/api/streamer/{streamerId}/clips"],
      ["get", "/api/viewer/dashboard-layout/{channelId}"],
      ["get", "/api/viewer/privacy/export/{jobId}"],
      ["get", "/api/viewer/privacy/export/{jobId}/download"],
      ["get", "/api/viewer/{viewerId}/channels/{channelId}/lifetime-stats"],
    ];
    for (const [method, pathName] of exemptOps) {
      const segment = segmentOf(method, pathName);
      expect(segment).not.toContain("未知");
      expect(segment).not.toContain("任何 query");
    }
  });

  it("components schema 無未引用者（YE 刪 AdminObjectResponse）", () => {
    const yaml = fs.readFileSync(OPENAPI, "utf8");
    const schemasIdx = yaml.indexOf("\n  schemas:");
    expect(schemasIdx).toBeGreaterThanOrEqual(0);
    const defined = [...yaml.slice(schemasIdx).matchAll(/^ {4}(\w+):$/gm)].map((m) => m[1]);
    const refs = new Set([...yaml.matchAll(/#\/components\/schemas\/(\w+)/g)].map((m) => m[1]));
    expect(defined.length).toBeGreaterThan(20);
    expect(defined.filter((name) => !refs.has(name))).toEqual([]);
  });
});

// 原始碼 500 形狀集合鎖。文件化形狀（InternalError /
// AdminInternalError / 2 inline）只涵蓋下列來源；新增專屬 code 或
// 手寫形狀未同步文件與稽核表（SPECIAL_INTERNAL_ERROR_CODES /
// ADMIN_INTERNAL_ERROR_OPERATIONS）即紅。
describe("原始碼 500 回應形狀集合（ZP）", () => {
  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(full);
      return entry.name.endsWith(".ts") ? [full] : [];
    });
  }

  it("sendError 500 code 集合恰為 INTERNAL_ERROR + 三個 auth 專屬 code", () => {
    const codes = new Set<string>();
    for (const file of sourceFiles(path.join(BACKEND_ROOT, "src"))) {
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/sendError\(\s*res,\s*500,\s*"([A-Z_]+)"/g)) {
        codes.add(m[1]!);
      }
    }
    expect([...codes].sort()).toEqual([
      "AUTH_EXCHANGE_FAILED",
      "AUTH_REFRESH_FAILED",
      "AUTH_SOCKET_TOKEN_FAILED",
      "INTERNAL_ERROR",
    ]);
  });

  it("手寫 res.status(500).json 檔案與次數恰為已文件化特殊形狀", () => {
    const counts: Record<string, number> = {};
    for (const file of sourceFiles(path.join(BACKEND_ROOT, "src"))) {
      const src = fs.readFileSync(file, "utf8");
      const n = [...src.matchAll(/res\.status\(500\)\.json\(/g)].length;
      if (n > 0) counts[path.relative(BACKEND_ROOT, file)] = n;
    }
    expect(counts).toEqual({
      // app.ts 全域 handler development 分支（message/stack，info 明記）
      "src/app.ts": 1,
      // health/detailed handler 形狀（inline anyOf）
      "src/modules/admin/health.routes.ts": 1,
      // admin success envelope（AdminInternalError；stats 兩處）
      "src/modules/admin/performance.routes.ts": 6,
      "src/modules/admin/token-management.routes.ts": 6,
      // revenue export PDF suggestion 形狀（RevenueExportErrorResponse）
      "src/modules/streamer/revenue.controller.ts": 1,
    });
  });
});

// 錯誤 code 文件化集合鎖：後端實際回的每個 code 都必須出現在
// openapi.yaml（詞邊界比對，避免 AUTH_TOKEN_INVALID 被
// AUTH_TOKEN_INVALIDATED 的子字串假綠）。401 專屬 code 另以
// 例外操作表精確鎖：一般操作三碼在 Unauthorized 元件與 info
// 共通規則，logout/refresh/socket-token/extension 兩操作的
// 集合不同，寫在各自 description。
describe("錯誤 code 文件化集合", () => {
  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(full);
      return entry.name.endsWith(".ts") ? [full] : [];
    });
  }
  const yaml = () => fs.readFileSync(OPENAPI, "utf8");
  const documented = (code: string) => new RegExp(`\\b${code}\\b`).test(yaml());

  // 不經 HTTP 回應、故不文件化的 code（新增豁免須附理由）：
  // - INVALID_LAYOUT_FORMAT：路由 validateRequest schema（最多 50 項）
  //   比 service（最多 100 項）嚴，壞 layout 先回 VALIDATION_ERROR，
  //   HTTP 不可達。
  // - REFRESH_TOKEN_INVALID / TOKEN_REVOKED：內部錯誤，呼叫端轉譯為
  //   TWITCH_REAUTH_REQUIRED 或結果狀態，不直接回 HTTP。
  const UNDOCUMENTED_EXEMPT = new Set([
    "INVALID_LAYOUT_FORMAT",
    "REFRESH_TOKEN_INVALID",
    "TOKEN_REVOKED",
  ]);

  it("sendError 字面 code 全數文件化", () => {
    const codes = new Set<string>();
    for (const file of sourceFiles(path.join(BACKEND_ROOT, "src"))) {
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/sendError\(\s*res,\s*\d+,\s*"([A-Z_]+)"/g)) {
        codes.add(m[1]!);
      }
    }
    expect(codes.size).toBeGreaterThan(20);
    expect([...codes].filter((code) => !documented(code))).toEqual([]);
  });

  it("401 sendError code 集合恰為文件化的六碼", () => {
    const codes = new Set<string>();
    for (const file of sourceFiles(path.join(BACKEND_ROOT, "src"))) {
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/sendError\(\s*res,\s*401,\s*"([A-Z_]+)"/g)) {
        codes.add(m[1]!);
      }
    }
    expect([...codes].sort()).toEqual([
      "AUTH_REFRESH_TOKEN_INVALID",
      "AUTH_REFRESH_TOKEN_MISSING",
      "AUTH_TOKEN_INVALID",
      "AUTH_TOKEN_INVALIDATED",
      "AUTH_USER_NOT_FOUND",
      "UNAUTHORIZED",
    ]);
  });

  it("401 例外操作的 description 列出其專屬 code", () => {
    const doc = loadOpenApi() as unknown as {
      paths: Record<string, Record<string, { description?: string }>>;
      responses: Record<string, { description?: string }>;
    };
    const unauthorized = doc.responses.Unauthorized?.description ?? "";
    for (const code of ["UNAUTHORIZED", "AUTH_TOKEN_INVALID", "AUTH_TOKEN_INVALIDATED"]) {
      expect(unauthorized).toMatch(new RegExp(`\\b${code}\\b`));
    }
    const exceptions: Record<string, string[]> = {
      "/api/auth/logout": ["UNAUTHORIZED"],
      "/api/auth/refresh": [
        "AUTH_REFRESH_TOKEN_MISSING",
        "AUTH_REFRESH_TOKEN_INVALID",
        "AUTH_TOKEN_INVALIDATED",
      ],
      "/api/auth/socket-token": ["UNAUTHORIZED", "AUTH_USER_NOT_FOUND", "AUTH_TOKEN_INVALIDATED"],
      "/api/extension/auth-token": [
        "UNAUTHORIZED",
        "AUTH_TOKEN_INVALID",
        "AUTH_USER_NOT_FOUND",
        "AUTH_TOKEN_INVALIDATED",
      ],
      "/api/extension/heartbeat": [
        "UNAUTHORIZED",
        "AUTH_TOKEN_INVALID",
        "AUTH_USER_NOT_FOUND",
        "AUTH_TOKEN_INVALIDATED",
      ],
    };
    for (const [pathName, codes] of Object.entries(exceptions)) {
      const description = doc.paths[pathName]?.post?.description ?? "";
      for (const code of codes) {
        expect({ pathName, code, ok: new RegExp(`\\b${code}\\b`).test(description) }).toEqual({
          pathName,
          code,
          ok: true,
        });
      }
    }
  });

  it("AppError 子類與 throw 型 code 文件化或在豁免清單", () => {
    const codes = new Set<string>();
    for (const file of sourceFiles(path.join(BACKEND_ROOT, "src"))) {
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/super\([^)]*"([A-Z][A-Z_]+)"/g)) codes.add(m[1]!);
      for (const m of src.matchAll(
        /new (?:BadRequestError|ForbiddenError|NotFoundError)\([^)]*"([A-Z][A-Z_]+)"/g
      )) {
        codes.add(m[1]!);
      }
    }
    expect(codes.size).toBeGreaterThan(5);
    expect(
      [...codes].filter((code) => !documented(code) && !UNDOCUMENTED_EXEMPT.has(code))
    ).toEqual([]);
    // 豁免清單不得腐爛：豁免的 code 必須仍存在於原始碼
    for (const code of UNDOCUMENTED_EXEMPT) expect(codes.has(code)).toBe(true);
  });

  it("sendError 非字面 code 呼叫點恰為已登記的動態來源", () => {
    // 動態來源的可能 code：app.ts 全域 handler（AppError 子類與
    // 狀態文字推導）、settings/dashboard-layout/revenue controller
    // 轉送 service 錯誤的 code（文件化或豁免清單涵蓋）、
    // revenue 507 SUBSCRIPTION_LIMIT_EXCEEDED。
    const counts: Record<string, number> = {};
    for (const file of sourceFiles(path.join(BACKEND_ROOT, "src"))) {
      const src = fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("//"))
        .join("\n");
      const n = [...src.matchAll(/sendError\(\s*res,(?!\s*\d+,\s*")[^)]/g)].length;
      if (n > 0) counts[path.relative(BACKEND_ROOT, file)] = n;
    }
    expect(counts).toEqual({
      "src/app.ts": 2,
      "src/modules/auth/auth.controller.ts": 1,
      "src/modules/streamer/revenue.controller.ts": 2,
      "src/modules/streamer/streamer-settings.controller.ts": 5,
      "src/modules/viewer/dashboard-layout.controller.ts": 2,
    });
  });
});

// YJ 變異自測：合成文件逐一破壞，稽核與 responseSchema 必須紅。
describe("openapi 錯誤回應稽核變異自測（YJ）", () => {
  const errorContent = {
    "application/json": { schema: { $ref: "#/components/schemas/Error" } },
  };
  function syntheticDoc(): OpenApiDoc {
    return {
      paths: {
        "/x": {
          get: {
            security: [{ cookieAuth: [] }],
            description: "錯誤回應：400 參數不合法（BAD_REQUEST）",
            responses: {
              "200": { description: "ok", content: errorContent },
              "400": { $ref: "#/components/responses/BadRequest" },
              "401": { $ref: "#/components/responses/Unauthorized" },
              "500": { $ref: "#/components/responses/InternalError" },
            },
          },
        },
      },
      schemas: { Error: { type: "object" } },
      responses: {
        BadRequest: { description: "請求參數不合法", content: errorContent },
        Unauthorized: { description: "登入憑證缺少、無效或已失效", content: errorContent },
        InternalError: { description: "未預期錯誤", content: errorContent },
      },
    } as unknown as OpenApiDoc;
  }
  type MutableDoc = {
    paths: Record<string, Record<string, Record<string, unknown>>>;
    responses: Record<string, unknown>;
  };
  // 合成文件只有 /x 一操作，變體/專屬 code 表注入空表，
  // 否則真文件全表會因操作不存在（清單腐爛）全紅、變異失去意義。
  const audit = (
    doc: OpenApiDoc,
    tables: {
      adminInternalErrorOperations?: ReadonlySet<string>;
      specialInternalErrorCodes?: Record<string, string>;
    } = {}
  ) =>
    auditErrorResponses(doc, {
      inlineExceptions: {},
      adminInternalErrorOperations: tables.adminInternalErrorOperations ?? new Set(),
      specialInternalErrorCodes: tables.specialInternalErrorCodes ?? {},
    });
  const responsesOf = (doc: MutableDoc) =>
    doc.paths["/x"]!.get!.responses as Record<string, unknown>;

  it("合成基準文件通過稽核且 responseSchema 解析 $ref", () => {
    const doc = syntheticDoc();
    expect(audit(doc)).toEqual([]);
    expect(responseSchema(doc, "get", "/x", 401)).toEqual({
      $ref: "#/components/schemas/Error",
    });
  });

  it.each([
    [
      "401 改回只有 description（無 body）",
      (doc: MutableDoc) => {
        responsesOf(doc)["401"] = { description: "未認證" };
      },
    ],
    [
      "$ref 旁加 description sibling",
      (doc: MutableDoc) => {
        responsesOf(doc)["401"] = {
          $ref: "#/components/responses/Unauthorized",
          description: "未認證",
        };
      },
    ],
    [
      "400 指向錯誤元件 Unauthorized",
      (doc: MutableDoc) => {
        responsesOf(doc)["400"] = { $ref: "#/components/responses/Unauthorized" };
      },
    ],
    [
      "刪掉整個 401（security 還在）",
      (doc: MutableDoc) => {
        delete responsesOf(doc)["401"];
      },
    ],
    [
      "400 inline 空 schema 假綠",
      (doc: MutableDoc) => {
        responsesOf(doc)["400"] = {
          description: "參數不合法",
          content: { "application/json": { schema: {} } },
        };
      },
    ],
    [
      "跨區引用 #/components/schemas/Unauthorized",
      (doc: MutableDoc) => {
        responsesOf(doc)["401"] = { $ref: "#/components/schemas/Unauthorized" };
      },
    ],
    [
      "新增未引用元件",
      (doc: MutableDoc) => {
        doc.responses.NotFound = { description: "資源不存在", content: errorContent };
      },
    ],
    [
      "description 缺錯誤回應段",
      (doc: MutableDoc) => {
        doc.paths["/x"]!.get!.description = "沒有說明";
      },
    ],
    [
      "狀態鍵 4XX",
      (doc: MutableDoc) => {
        responsesOf(doc)["4XX"] = { $ref: "#/components/responses/BadRequest" };
      },
    ],
    [
      "元件內容被改成非 Error",
      (doc: MutableDoc) => {
        doc.responses.Unauthorized = {
          description: "登入憑證缺少、無效或已失效",
          content: { "application/json": { schema: { type: "object" } } },
        };
      },
    ],
  ])("變異：%s 會紅", (_name, mutate) => {
    const doc = syntheticDoc();
    mutate(doc as unknown as MutableDoc);
    expect(audit(doc).length).toBeGreaterThan(0);
  });

  // ZP 變異：比對錯誤訊息而非只看長度——刪 500 時 InternalError
  // 同時變死元件，只看 length 會被死元件規則假綠掩蓋完整性鎖失效。
  it("變異：刪掉 500 觸發完整性鎖訊息", () => {
    const doc = syntheticDoc();
    delete responsesOf(doc as unknown as MutableDoc)["500"];
    expect(audit(doc).join("\n")).toMatch(/未文件化 500/);
  });

  it("變異：500 指向錯誤元件（BadRequest）會紅", () => {
    const doc = syntheticDoc();
    responsesOf(doc as unknown as MutableDoc)["500"] = {
      $ref: "#/components/responses/BadRequest",
    };
    expect(audit(doc).join("\n")).toMatch(/\$ref 應為 responses\/InternalError/);
  });

  it("變異：表外操作用 AdminInternalError 變體會紅", () => {
    const doc = syntheticDoc() as unknown as MutableDoc;
    responsesOf(doc)["500"] = { $ref: "#/components/responses/AdminInternalError" };
    (doc.responses as Record<string, unknown>).AdminInternalError = {
      description: "未預期錯誤",
      content: {
        "application/json": {
          schema: {
            anyOf: [
              { $ref: "#/components/schemas/AdminErrorResponse" },
              { $ref: "#/components/schemas/Error" },
            ],
          },
        },
      },
    };
    expect(audit(doc as unknown as OpenApiDoc).join("\n")).toMatch(
      /\$ref 應為 responses\/InternalError/
    );
  });

  it("變異：AdminInternalError 元件內容被改成純 Error 會紅", () => {
    const doc = syntheticDoc() as unknown as MutableDoc;
    (doc.responses as Record<string, unknown>).AdminInternalError = {
      description: "未預期錯誤",
      content: errorContent,
    };
    expect(
      audit(doc as unknown as OpenApiDoc, {
        adminInternalErrorOperations: new Set(["get /x"]),
      }).join("\n")
    ).toMatch(/AdminInternalError: content/);
  });

  it("變異：專屬 code 表操作 description 缺 500/code 會紅", () => {
    const doc = syntheticDoc();
    expect(
      audit(doc, { specialInternalErrorCodes: { "get /x": "AUTH_EXCHANGE_FAILED" } }).join("\n")
    ).toMatch(/專屬 500 code AUTH_EXCHANGE_FAILED/);
  });

  it("變異：表外操作 description 提 500 會紅", () => {
    const doc = syntheticDoc() as unknown as MutableDoc;
    doc.paths["/x"]!.get!.description = "錯誤回應：400 參數不合法（BAD_REQUEST）；500 未預期錯誤";
    expect(audit(doc as unknown as OpenApiDoc).join("\n")).toMatch(/不在專屬 code 表/);
  });

  it("變異：變體/專屬 code 表列不存在操作會紅（清單腐爛）", () => {
    const doc = syntheticDoc();
    const errors = audit(doc, {
      adminInternalErrorOperations: new Set(["get /nope"]),
      specialInternalErrorCodes: { "get /nope": "X_FAILED" },
    }).join("\n");
    expect(errors).toMatch(/AdminInternalError 操作表 get \/nope/);
    expect(errors).toMatch(/專屬 500 code 表 get \/nope/);
  });

  it("變異：responseSchema 對 sibling/不存在/跨區 $ref throw", () => {
    const sibling = syntheticDoc();
    responsesOf(sibling as unknown as MutableDoc)["401"] = {
      $ref: "#/components/responses/Unauthorized",
      description: "未認證",
    };
    expect(() => responseSchema(sibling, "get", "/x", 401)).toThrow(/sibling/);

    const missing = syntheticDoc();
    responsesOf(missing as unknown as MutableDoc)["401"] = {
      $ref: "#/components/responses/Nope",
    };
    expect(() => responseSchema(missing, "get", "/x", 401)).toThrow(/不存在/);

    const cross = syntheticDoc();
    responsesOf(cross as unknown as MutableDoc)["401"] = {
      $ref: "#/components/schemas/Error",
    };
    expect(() => responseSchema(cross, "get", "/x", 401)).toThrow(/不支援/);
  });
});
