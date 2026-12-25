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
