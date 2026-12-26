import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { assertWritableDirs, writableDirsToCheck } from "../writable-dirs";

describe("writable-dirs", () => {
  it("目錄清單含狀態檔、WAL 與匯出目錄且去重", () => {
    const dirs = writableDirsToCheck("/srv/app");
    expect(dirs.length).toBeGreaterThanOrEqual(2);
    expect(dirs.length).toBe(new Set(dirs).size);
    expect(dirs.some((dir) => dir.endsWith("exports"))).toBe(true);
  });

  it("可寫目錄通過、不存在的目錄自動建立", () => {
    const base = mkdtempSync(path.join(tmpdir(), "writable-dirs-"));
    try {
      expect(() => assertWritableDirs([path.join(base, "a", "b")])).not.toThrow();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("路徑被檔案擋住時 throw 並指出 chown 修法", () => {
    const base = mkdtempSync(path.join(tmpdir(), "writable-dirs-"));
    try {
      const blocker = path.join(base, "blocker");
      writeFileSync(blocker, "x");
      expect(() => assertWritableDirs([path.join(blocker, "sub")])).toThrow(/chown -R 1000:1000/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
