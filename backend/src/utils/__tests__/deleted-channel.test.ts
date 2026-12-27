/**
 * 刪帳頻道佔位值（前綴與名稱）曾在多處各寫一份字面，改常數漏改
 * 任一處，假 ID 就會進 Helix 批次整批失敗。本測試鎖定：字面只
 * 能出現在後端與前端各自的定義檔、兩邊名稱一致、常數值不漂移。
 * 測試檔本身保留字面當獨立 oracle，不在掃描範圍。
 */
import fs from "fs";
import path from "path";

import {
  DELETED_CHANNEL_ID_LIKE_PATTERN,
  DELETED_CHANNEL_ID_PREFIX,
  DELETED_CHANNEL_NAME,
} from "../deleted-channel";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SCAN_ROOTS = [
  path.join(REPO_ROOT, "backend/src"),
  path.join(REPO_ROOT, "frontend/src"),
  path.join(REPO_ROOT, "extension/src"),
];
const DEFINITION_FILES = [
  "backend/src/utils/deleted-channel.ts",
  "frontend/src/lib/deleted-channel.ts",
];

// 前面要求引號，避免命中常數名稱本身（如 DELETED_CHANNEL_ID_PREFIX）
// 與註解中的 DELETED_CHANNEL_<id> 說明；跳脫寫法一併涵蓋。
const LITERAL_PATTERNS = [/["'`]DELETED\\*_CHANNEL/, /["'`]已刪除頻道["'`]/];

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

describe("刪帳頻道佔位常數", () => {
  it("常數值與既有資料寫入值一致", () => {
    expect(DELETED_CHANNEL_ID_PREFIX).toBe("DELETED_CHANNEL_");
    expect(DELETED_CHANNEL_NAME).toBe("已刪除頻道");
    expect(DELETED_CHANNEL_ID_LIKE_PATTERN).toBe("DELETED\\_CHANNEL\\_%");
  });

  it("字面只出現在前後端定義檔，不得再寫死於正式碼", () => {
    const hits: string[] = [];
    for (const root of SCAN_ROOTS) {
      const files = collectSourceFiles(root);
      // 路徑寫錯會掃到空集合而假綠，先確認每個根目錄真的有檔案
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const src = fs.readFileSync(file, "utf8");
        if (LITERAL_PATTERNS.some((pattern) => pattern.test(src))) {
          hits.push(path.relative(REPO_ROOT, file).split(path.sep).join("/"));
        }
      }
    }
    expect(hits.sort()).toEqual([...DEFINITION_FILES].sort());
  });

  it("前端鏡像定義與後端名稱一致", () => {
    const frontend = fs.readFileSync(
      path.join(REPO_ROOT, "frontend/src/lib/deleted-channel.ts"),
      "utf8"
    );
    expect(frontend).toContain(
      `export const DELETED_CHANNEL_NAME = ${JSON.stringify(DELETED_CHANNEL_NAME)};`
    );
  });
});
