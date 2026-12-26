/**
 * Heartbeat buffer WAL（AER，rescore-2 #60）：已回 200 的心跳在回應前
 * append 落盤，程序強制終止（SIGKILL/OOM）後下次啟動復原重放，
 * 不再只靠記憶體 buffer + 優雅關機 drain。
 *
 * 設計（與 Claude 辯論共識）：
 * - append-only JSONL，每筆前置換行：磁碟滿寫出半行時，下一筆不會
 *   被半行污染（復原時壞行逐行略過計數，不印原行——含 viewer 明細）。
 * - 不 fsync：目標是程序強制終止，OS page cache 已足夠；fsync 本機
 *   實測平均約 32ms/筆（append 本身約 11µs、約 287 bytes/筆），
 *   逐筆 fsync 會把心跳延遲放大三個數量級。斷電/OS crash 不涵蓋。
 * - 路徑：HEARTBEAT_BUFFER_STATE_PATH，否則 FOLLOW_SYNC_STATE_PATH
 *   同目錄（正式環境已掛 volume），再否則 cwd/tmp（只撐得過同一
 *   容器原地重啟，部署重建會遺失，見 deploy/vps/README.md）。
 *   只支援單實例（與 cron 無 leader lock 的既有限制一致），多實例
 *   共用同一檔會互相覆蓋。
 * - 必須由 server.ts 在 listen 前呼叫 initHeartbeatWal 啟用並復原；
 *   未呼叫時停用（測試/一次性 script 載入 app 不碰真實狀態檔）。
 *   復原若在 listen 後才做，第一次 flush 的快照重寫會蓋掉舊資料。
 * - flush 結束後以當下 buffer 快照原子重寫（tmp+rename）壓縮：
 *   written/dropped 移除、failed requeue 與 flush 期間新入列保留。
 *   append 與重寫都是同步區塊、flush 單一序列化，不會交錯遺失；
 *   每筆 appendFileSync 開檔（不用長駐 fd，避免 rename 後寫舊 inode）。
 * - append 失敗不擋回應（回 503 會讓 DB 健康時也全部拒收）：保留
 *   記憶體 buffer、節流 log，下次 flush 快照重寫補回。
 * - 復原重放靠 flush 的 DB dedupKey 冪等；receivedAt 超過 24h 的
 *   丟棄（dedup 列最少 2 天就清，太晚重放會重複計時）。
 * - 檔案 0o600：含 viewerId/channelId，同意/刪帳過濾在 flush 時做。
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import path from "path";
import { readEnv } from "../../config/env-schema";
import { logger } from "../../utils/logger";
import { HEARTBEAT_RETRY_WINDOW_MS } from "./heartbeat-ingest-config";
import type { PendingHeartbeat } from "./heartbeat-ingest.types";

let walEnabled = false;
let walDirReady = false;
let lastWalErrorLogAt = 0;
const WAL_ERROR_LOG_THROTTLE_MS = 60 * 1000;

function walPath(): string {
  const explicit = readEnv("HEARTBEAT_BUFFER_STATE_PATH");
  if (explicit) return explicit;
  const followSyncPath = readEnv("FOLLOW_SYNC_STATE_PATH");
  if (followSyncPath) {
    return path.join(path.dirname(followSyncPath), "heartbeat-buffer-wal.jsonl");
  }
  return path.join(process.cwd(), "tmp", "heartbeat-buffer-wal.jsonl");
}

function logWalError(action: string, error: unknown): void {
  const now = Date.now();
  if (now - lastWalErrorLogAt < WAL_ERROR_LOG_THROTTLE_MS) return;
  lastWalErrorLogAt = now;
  logger.error("EXTENSION", `Heartbeat WAL ${action} 失敗（心跳保留於記憶體 buffer）`, error);
}

function ensureWalDir(filePath: string): void {
  if (walDirReady) return;
  mkdirSync(path.dirname(filePath), { recursive: true });
  walDirReady = true;
}

interface WalRecord {
  dedupKey: string;
  viewerId: string;
  channelId: string;
  heartbeatTimestamp: string;
  date: string;
  watchSeconds: number;
  lastWatchedAt: string;
  receivedAt: string;
}

function serialize(pending: PendingHeartbeat): string {
  const record: WalRecord = {
    dedupKey: pending.dedupKey,
    viewerId: pending.viewerId,
    channelId: pending.channelId,
    heartbeatTimestamp: pending.heartbeatTimestamp.toISOString(),
    date: pending.date.toISOString(),
    watchSeconds: pending.watchSeconds,
    lastWatchedAt: pending.lastWatchedAt.toISOString(),
    receivedAt: pending.receivedAt.toISOString(),
  };
  return JSON.stringify(record);
}

function parseRecord(line: string): PendingHeartbeat | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Partial<WalRecord>;
  if (
    typeof record.dedupKey !== "string" ||
    !record.dedupKey ||
    typeof record.viewerId !== "string" ||
    !record.viewerId ||
    typeof record.channelId !== "string" ||
    !record.channelId ||
    typeof record.watchSeconds !== "number" ||
    !Number.isFinite(record.watchSeconds) ||
    record.watchSeconds < 0
  ) {
    return null;
  }
  const heartbeatTimestamp = new Date(record.heartbeatTimestamp ?? "");
  const date = new Date(record.date ?? "");
  const lastWatchedAt = new Date(record.lastWatchedAt ?? "");
  const receivedAt = new Date(record.receivedAt ?? "");
  // 無效日期進 flush 會丟 RangeError 且非資料類錯誤，永遠重排卡死
  if (
    [heartbeatTimestamp, date, lastWatchedAt, receivedAt].some((d) => Number.isNaN(d.getTime()))
  ) {
    return null;
  }
  return {
    dedupKey: record.dedupKey,
    viewerId: record.viewerId,
    channelId: record.channelId,
    heartbeatTimestamp,
    date,
    watchSeconds: record.watchSeconds,
    lastWatchedAt,
    receivedAt,
  };
}

/**
 * 啟用 WAL 並讀回復原項目（server.ts listen 前呼叫一次）。
 * 重複呼叫回空陣列（已復原過，不重放）。
 */
export function initHeartbeatWal(): PendingHeartbeat[] {
  if (walEnabled) return [];
  walEnabled = true;
  const filePath = walPath();
  let raw: string;
  try {
    if (!existsSync(filePath)) return [];
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    logWalError("讀取復原", error);
    return [];
  }
  const nowMs = Date.now();
  const recovered = new Map<string, PendingHeartbeat>();
  let invalidCount = 0;
  let expiredCount = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const pending = parseRecord(line);
    if (!pending) {
      invalidCount += 1;
      continue;
    }
    if (nowMs - pending.receivedAt.getTime() > HEARTBEAT_RETRY_WINDOW_MS) {
      expiredCount += 1;
      continue;
    }
    if (!recovered.has(pending.dedupKey)) {
      recovered.set(pending.dedupKey, pending);
    }
  }
  if (invalidCount > 0 || expiredCount > 0) {
    logger.warn(
      "EXTENSION",
      `Heartbeat WAL 復原略過 ${invalidCount} 筆損壞、${expiredCount} 筆超過 24 小時的心跳`
    );
  }
  return [...recovered.values()];
}

/** 入列後、回 200 前同步 append；失敗只 log 不擋回應（見檔頭）。 */
export function appendHeartbeatWal(pending: PendingHeartbeat): void {
  if (!walEnabled) return;
  try {
    const filePath = walPath();
    ensureWalDir(filePath);
    appendFileSync(filePath, `\n${serialize(pending)}`, { mode: 0o600 });
  } catch (error) {
    logWalError("append", error);
  }
}

/** flush 結束後以 buffer 快照原子重寫壓縮（tmp+rename）。 */
export function rewriteHeartbeatWal(entries: PendingHeartbeat[]): void {
  if (!walEnabled) return;
  try {
    const filePath = walPath();
    ensureWalDir(filePath);
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    const body = entries.map((pending) => `\n${serialize(pending)}`).join("");
    writeFileSync(tmpPath, body, { mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (error) {
    logWalError("快照重寫", error);
  }
}

/* istanbul ignore next -- test-only helper */
export function resetHeartbeatWalForTesting(): void {
  if (walEnabled) {
    try {
      rmSync(walPath(), { force: true });
    } catch {
      // 測試清理失敗不擋
    }
  }
  walEnabled = false;
  walDirReady = false;
  lastWalErrorLogAt = 0;
}
