/**
 * 啟動時可寫目錄試寫檢查。
 *
 * 容器預設以 node（uid 1000）執行；VPS volume 若仍是 root 擁有，
 * 狀態檔與匯出寫入會失敗但健康檢查照樣全綠、不會自動回滾，過期
 * 匯出 ZIP 也刪不掉。production 啟動前逐一試寫，任一失敗就 throw
 * 讓程序退出、部署健康檢查失敗並回滾，把靜默降級變成可見失敗。
 * 修法見 deploy/vps/README.md「容器非 root」（volume chown 1000）。
 */
import { accessSync, constants, mkdirSync } from "fs";
import path from "path";

import { readEnv } from "../config/env-schema";

/** 需要可寫的目錄（狀態檔、WAL、匯出），與各呼叫端預設路徑一致。 */
export function writableDirsToCheck(cwd: string = process.cwd()): string[] {
  const followSyncPath =
    readEnv("FOLLOW_SYNC_STATE_PATH") ??
    path.join(cwd, "tmp", "follow-sync-maintenance-state.json");
  const heartbeatPath =
    readEnv("HEARTBEAT_BUFFER_STATE_PATH") ??
    path.join(path.dirname(followSyncPath), "heartbeat-buffer-wal.jsonl");
  const exportDir = readEnv("EXPORT_STORAGE_PATH");
  return [
    ...new Set([
      path.dirname(followSyncPath),
      path.dirname(heartbeatPath),
      path.resolve(cwd, exportDir),
    ]),
  ];
}

/** 目錄不存在先建立（volume 首次掛載為空），再驗寫入權限。 */
export function assertWritableDirs(dirs: string[]): void {
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
    } catch (error) {
      throw new Error(
        `可寫目錄檢查失敗：${dir} 不可寫（執行 uid=${process.getuid?.() ?? "unknown"}）。` +
          "容器以 node（uid 1000）執行時，VPS volume 須先 chown -R 1000:1000，" +
          "步驟見 deploy/vps/README.md「容器非 root」。" +
          `（${error instanceof Error ? error.message : String(error)}）`
      );
    }
  }
}
