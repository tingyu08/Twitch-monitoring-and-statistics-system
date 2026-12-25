/**
 * 第 6 輪審查 VI（DOC-5）：.env.example 曾缺 REDIS_URL、
 * ENABLE_DISTRIBUTED_MODE、SESSION_WRITE_AUTHORITY 等實際讀取的變數，
 * 照範例設定的人無從得知怎麼啟用 Redis/BullMQ。本測試靜態掃描程式
 * 實際讀取的環境變數，與範例檔（backend/frontend）及 extension README
 * 對照：新增 env 未補文件、或範例留下程式已不讀的過期變數，都會失敗。
 */
import fs from "fs";
import path from "path";

const BACKEND_ROOT = path.resolve(__dirname, "../..");
const REPO_ROOT = path.resolve(BACKEND_ROOT, "..");

// 框架/工具自行設定、不需使用者填寫的變數。
const FRAMEWORK_VARS = new Set(["NODE_ENV"]);

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules") {
        out.push(...collectSourceFiles(full));
      }
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

function envVarsReadBy(files: string[]): Set<string> {
  const vars = new Set<string>();
  for (const file of files) {
    if (path.basename(file) === "setupTests.ts") continue;
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)/g)) vars.add(m[1]);
    for (const m of src.matchAll(/process\.env\[["']([A-Z_][A-Z0-9_]*)["']\]/g)) vars.add(m[1]);
    // config/env.ts 的 getRequiredEnv("KEY") 與 pool-config 的 env.KEY 參數讀法
    for (const m of src.matchAll(/getRequiredEnv\("([A-Z_][A-Z0-9_]*)"/g)) vars.add(m[1]);
    // WA（ARC-5）：集中宣告於 config/env-schema.ts 的變數以 readEnv("KEY") 讀取。
    // 掃呼叫端而非 schema 宣告，「有宣告、沒人讀」的變數仍會被判過期。
    for (const m of src.matchAll(/\breadEnv\(\s*"([A-Z_][A-Z0-9_]*)"/g)) vars.add(m[1]);
    for (const m of src.matchAll(/\benv\.([A-Z_][A-Z0-9_]{2,})\b/g)) vars.add(m[1]);
  }
  return vars;
}

function varsInExample(examplePath: string): Set<string> {
  const text = fs.readFileSync(examplePath, "utf8");
  const vars = new Set<string>();
  for (const m of text.matchAll(/^\s*#?\s*([A-Z_][A-Z0-9_]*)=/gm)) vars.add(m[1]);
  return vars;
}

describe("env example coverage (DOC-5)", () => {
  it("backend/.env.example covers every var the backend reads, with no stale entries", () => {
    const files = [
      ...collectSourceFiles(path.join(BACKEND_ROOT, "src")),
      path.join(BACKEND_ROOT, "prisma.config.ts"),
    ];
    const read = envVarsReadBy(files);
    const documented = varsInExample(path.join(BACKEND_ROOT, ".env.example"));

    const missing = [...read].filter((v) => !documented.has(v)).sort();
    const stale = [...documented].filter((v) => !read.has(v)).sort();
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  it("frontend/.env.example covers every var the frontend reads, with no stale entries", () => {
    const read = envVarsReadBy(collectSourceFiles(path.join(REPO_ROOT, "frontend/src")));
    for (const v of FRAMEWORK_VARS) read.delete(v);
    const documented = varsInExample(path.join(REPO_ROOT, "frontend/.env.example"));

    const missing = [...read].filter((v) => !documented.has(v)).sort();
    const stale = [...documented].filter((v) => !read.has(v)).sort();
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  it("extension build var is documented in extension/README.md", () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, "extension/README.md"), "utf8");
    expect(readme).toContain("VITE_API_BASE_URL");
  });
});

// WA/WM/XX（ARC-5）防退化：已集中宣告的變數不得再被直接讀取，
// schema 的每個 key 都要有人讀，動態 key 讀取只允許 env.ts 本身。
// XX 收尾後直讀殘餘全部分類列入下方清單：新增未分類直讀會失敗，
// 逼新增 env 先決定遷移或刻意保留（理由見 config/env-schema.ts 檔頭）。
describe("env schema migration guard (WA/WM/XX)", () => {
  function backendSourceFiles(): string[] {
    return collectSourceFiles(path.join(BACKEND_ROOT, "src")).filter(
      (file) => path.basename(file) !== "setupTests.ts"
    );
  }

  /** 掃 process.env.KEY、process.env["KEY"] 與解構 const { KEY } = process.env。 */
  function directReadKeys(src: string): Set<string> {
    const keys = new Set<string>();
    for (const m of src.matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)/g)) keys.add(m[1]);
    for (const m of src.matchAll(/process\.env\[["']([A-Z_][A-Z0-9_]*)["']\]/g)) keys.add(m[1]);
    for (const m of src.matchAll(/\{([^}]*)\}\s*=\s*process\.env\b/g)) {
      for (const part of m[1].split(",")) {
        const name = part.split(":")[0].trim();
        if (/^[A-Z_][A-Z0-9_]*$/.test(name)) keys.add(name);
      }
    }
    return keys;
  }

  it("migrated keys are not read directly anywhere", () => {
    const { ENV_SCHEMA_KEYS } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require("../config/env-schema") as typeof import("../config/env-schema");
    const migrated = new Set<string>(ENV_SCHEMA_KEYS);
    const violations: string[] = [];
    for (const file of backendSourceFiles()) {
      const rel = path.relative(path.join(BACKEND_ROOT, "src"), file);
      if (rel === path.join("config", "env-schema.ts")) continue;
      for (const key of directReadKeys(fs.readFileSync(file, "utf8"))) {
        if (migrated.has(key)) violations.push(`${rel}: ${key}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("every schema key has a readEnv call site", () => {
    const { ENV_SCHEMA_KEYS } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require("../config/env-schema") as typeof import("../config/env-schema");
    const read = new Set<string>();
    for (const file of backendSourceFiles()) {
      if (path.basename(file) === "env-schema.ts") continue;
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/\breadEnv\(\s*"([A-Z_][A-Z0-9_]*)"/g)) read.add(m[1]);
    }
    expect(ENV_SCHEMA_KEYS.filter((key: string) => !read.has(key))).toEqual([]);
  });

  it("dynamic process.env[name] reads only remain in config/env.ts", () => {
    const violations: string[] = [];
    for (const file of backendSourceFiles()) {
      const rel = path.relative(path.join(BACKEND_ROOT, "src"), file);
      if (rel === path.join("config", "env.ts")) continue;
      const src = fs.readFileSync(file, "utf8");
      if (/process\.env\[[^"']/.test(src)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });

  // XX 盤點結論：刻意保留直讀（雙向檢查——新增未列入或清單過期都失敗）。
  // 以變數名為單位，平行批次搬移檔案位置不會誤紅。
  const RETAINED_DIRECT_READS = new Set([
    // framework：strict enum 會擋 staging 等合法部署（env.ts 只警告打錯字）
    "NODE_ENV",
    "JEST_WORKER_ID",
    // secrets/identity：只驗存在/格式，env.ts 已有 production 檢查
    "TWITCH_CLIENT_ID",
    "TWITCH_CLIENT_SECRET",
    "APP_JWT_SECRET",
    "VIEWER_TOKEN_ENCRYPTION_KEY",
    "VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS",
    "EVENTSUB_SECRET",
    "EXCHANGE_CLIENT_IP_SECRET",
    "LOG_ID_HASH_KEY",
    "DATABASE_URL",
    // redirect/admin：空值語意已安全處理，遷移會改變留空行為（XX 辯論）
    "TWITCH_REDIRECT_URI",
    "TWITCH_VIEWER_REDIRECT_URI",
    "ADMIN_TWITCH_USER_IDS",
    "TWITCH_ALLOWED_REDIRECT_URIS",
    // cron 表達式：schema 驗不了 cron 語法，由 jobs/index 啟動預檢
    "AGGREGATE_DAILY_MESSAGES_CRON",
    "CHECK_LIVE_CRON",
    "CHANNEL_STATS_CRON",
    "CLEANUP_HEARTBEAT_DEDUP_CRON",
    "DATA_RETENTION_CRON_EXPRESSION",
    "STREAM_STATUS_CRON",
    "SYNC_SUBSCRIPTIONS_CRON",
    "SYNC_FOLLOWS_CRON",
    "UPDATE_LIVE_STATUS_CRON",
    "WATCH_TIME_RECONCILIATION_CRON",
    // 一次性驗證 script（src/scripts，update-lifetime 鄰近）
    "LIFETIME_RANKING_VERIFY_CHANNELS",
    "LIFETIME_RANKING_MAX_DELTA_MB",
  ]);

  // 平行批次檔案內的真殘餘，待 XR/XS 或後續批次遷移；允許先消失
  // （平行批次合併時不誤紅），但不允許新增未分類直讀。
  // XR 分類建議（XX 辯論）：REVENUE_TWURPLE TTL/MAX_ENTRIES strict
  // （NaN 讓清理/上限失效）、CLEANUP_INTERVAL lenient+TIMER_MAX 上限
  // （現有防護沒擋溢位變 ~1ms 迴圈）。
  const PENDING_MIGRATION_DIRECT_READS = new Set([
    "REVENUE_TWURPLE_CLIENT_TTL_MS",
    "REVENUE_TWURPLE_CLIENT_MAX_ENTRIES",
    "REVENUE_TWURPLE_CLIENT_CLEANUP_INTERVAL_MS",
    "TWITCH_CHAT_BOT_STREAMER_ID",
    "TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN",
  ]);

  it("every remaining direct read is classified retained or pending migration", () => {
    const actual = new Set<string>();
    for (const file of backendSourceFiles()) {
      const rel = path.relative(path.join(BACKEND_ROOT, "src"), file);
      if (rel === path.join("config", "env-schema.ts")) continue;
      for (const key of directReadKeys(fs.readFileSync(file, "utf8"))) actual.add(key);
    }
    const unclassified = [...actual]
      .filter((key) => !RETAINED_DIRECT_READS.has(key) && !PENDING_MIGRATION_DIRECT_READS.has(key))
      .sort();
    const staleRetained = [...RETAINED_DIRECT_READS].filter((key) => !actual.has(key)).sort();
    expect({ unclassified, staleRetained }).toEqual({ unclassified: [], staleRetained: [] });
  });

  it("jobs/index cron precheck list matches cron env vars read by jobs", () => {
    const jobsDir = path.join(BACKEND_ROOT, "src", "jobs");
    const readByJobs = new Set<string>();
    for (const file of collectSourceFiles(jobsDir)) {
      if (path.basename(file) === "index.ts") continue;
      for (const key of directReadKeys(fs.readFileSync(file, "utf8"))) {
        if (/_CRON(_EXPRESSION)?$/.test(key)) readByJobs.add(key);
      }
    }
    const indexSrc = fs.readFileSync(path.join(jobsDir, "index.ts"), "utf8");
    const prechecked = new Set<string>();
    for (const m of indexSrc.matchAll(/\["([A-Z_]+_CRON(?:_EXPRESSION)?)",\s*process\.env\./g)) {
      prechecked.add(m[1]);
    }
    expect([...prechecked].sort()).toEqual([...readByJobs].sort());
  });
});
