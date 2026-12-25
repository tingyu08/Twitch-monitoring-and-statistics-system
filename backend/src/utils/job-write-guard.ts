import { logger } from "./logger";
import { readEnv } from "../config/env-schema";

// 預設不加間隔：同 key 串行已保證不並發寫同一資源，固定等待只會讓
// 開關台等即時寫入排隊。大量刪除（bulkDelete）例外，保留節流避免
// 連續大批 DELETE 壓垮 DB；兩者都可用環境變數調整（設 0 關閉）。
// WA（ARC-5）：間隔為寬鬆欄位，非法值退預設並於啟動時警告
// （env-schema），行為與原 parseGapMs 一致。
const WRITE_GAP_MS = readEnv("JOB_WRITE_GAP_MS");
const BULK_DELETE_WRITE_GAP_MS = readEnv("JOB_BULK_DELETE_WRITE_GAP_MS");

export interface WriteGuardOptions {
  /** 大量刪除類寫入：與前一次同 key 寫入至少間隔 BULK_DELETE_WRITE_GAP_MS。 */
  bulkDelete?: boolean;
}

function resolveGapMs(options?: WriteGuardOptions): number {
  return Math.max(WRITE_GAP_MS, options?.bulkDelete ? BULK_DELETE_WRITE_GAP_MS : 0);
}
const GUARD_KEY_RETENTION_MS = readEnv("JOB_WRITE_GUARD_KEY_RETENTION_MS");
const KEY_CLEANUP_TRIGGER_SIZE = readEnv("JOB_WRITE_GUARD_KEY_CLEANUP_TRIGGER_SIZE");

let writeTail: Promise<void> = Promise.resolve();
let lastWriteCompletedAt = 0;
const writeTailsByKey = new Map<string, Promise<void>>();
const lastWriteCompletedAtByKey = new Map<string, number>();

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanupStaleGuardKeys(now: number): void {
  if (lastWriteCompletedAtByKey.size < KEY_CLEANUP_TRIGGER_SIZE) {
    return;
  }

  const staleBefore = now - Math.max(60_000, GUARD_KEY_RETENTION_MS);
  let cleaned = 0;

  for (const [key, lastCompletedAt] of lastWriteCompletedAtByKey.entries()) {
    if (lastCompletedAt > staleBefore) {
      continue;
    }
    if (writeTailsByKey.has(key)) {
      continue;
    }

    lastWriteCompletedAtByKey.delete(key);
    cleaned += 1;
  }

  if (cleaned > 0) {
    logger.debug("JobWriteGuard", `已清理 ${cleaned} 筆過期的 keyed guard 紀錄`);
  }
}

export async function runWithWriteGuard<T>(
  jobName: string,
  operation: () => Promise<T>,
  options?: WriteGuardOptions
): Promise<T> {
  const guardKey = resolveGuardKey(jobName);
  const gapMs = resolveGapMs(options);

  if (!guardKey) {
    return runWithGlobalGuard(jobName, operation, gapMs);
  }

  let releaseCurrent!: () => void;
  const previous = writeTailsByKey.get(guardKey) || Promise.resolve();

  let ourTail!: Promise<void>;
  ourTail = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  writeTailsByKey.set(guardKey, ourTail);

  await previous;

  const lastCompletedAt = lastWriteCompletedAtByKey.get(guardKey) || 0;
  const sinceLastWrite = Date.now() - lastCompletedAt;
  if (sinceLastWrite < gapMs) {
    await wait(gapMs - sinceLastWrite);
  }

  try {
    return await operation();
  } finally {
    const now = Date.now();
    lastWriteCompletedAtByKey.set(guardKey, now);
    releaseCurrent();
    if (writeTailsByKey.get(guardKey) === ourTail) {
      writeTailsByKey.delete(guardKey);
    }
    cleanupStaleGuardKeys(now);
    logger.debug("JobWriteGuard", `已釋放寫入槽位：${jobName}（key=${guardKey}）`);
  }
}

function resolveGuardKey(jobName: string): string | null {
  const configured = readEnv("JOB_WRITE_GUARD_MODE");
  if (configured === "global") {
    return null;
  }

  // key format: <resource>:<operation>，例如 stream-status:update-session
  const [resource] = jobName.split(":");
  return resource || null;
}

async function runWithGlobalGuard<T>(
  jobName: string,
  operation: () => Promise<T>,
  gapMs: number
): Promise<T> {
  let releaseCurrent!: () => void;
  const previous = writeTail;

  writeTail = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });

  await previous;

  const sinceLastWrite = Date.now() - lastWriteCompletedAt;
  if (sinceLastWrite < gapMs) {
    await wait(gapMs - sinceLastWrite);
  }

  try {
    return await operation();
  } finally {
    lastWriteCompletedAt = Date.now();
    releaseCurrent();
    logger.debug("JobWriteGuard", `已釋放全域寫入槽位：${jobName}`);
  }
}
