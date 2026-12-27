import { createHash } from "node:crypto";

import type { PrismaClient } from "@prisma/client";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import { recordQueryDuration } from "./query-metrics";
import { getQueryLabel } from "./query-label";
import { readEnv } from "../config/env-schema";

type SlowQueryLogState = {
  lastLoggedAt: number;
  lastSeenAt: number;
  suppressedCount: number;
  maxSuppressedDuration: number;
};

type SlowQueryAggregate = {
  model: string | undefined;
  operation: string;
  label?: string;
  sqlFingerprint?: string;
  count: number;
  maxDuration: number;
  totalDuration: number;
  lastDuration: number;
};

/** 一次慢查詢的歸因資訊。 */
export interface SlowQueryInfo {
  model: string | undefined;
  operation: string;
  duration: number;
  label?: string;
  sqlHash?: string;
  sqlFingerprint?: string;
}

const SLOW_QUERY_LOG_THROTTLE_MS = readEnv("SLOW_QUERY_LOG_THROTTLE_MS");
// 衍生預設：未設時由 throttle 推導，維持既有預設行為。
const SLOW_QUERY_LOG_STATE_TTL_MS =
  readEnv("SLOW_QUERY_LOG_STATE_TTL_MS") ??
  Math.max(10 * 60 * 1000, SLOW_QUERY_LOG_THROTTLE_MS * 10);
const SLOW_QUERY_TOP_N = Math.max(0, readEnv("SLOW_QUERY_TOP_N"));
const SLOW_QUERY_TOP_N_WINDOW_MS =
  readEnv("SLOW_QUERY_TOP_N_WINDOW_MS") ?? SLOW_QUERY_LOG_THROTTLE_MS;
const SLOW_QUERY_LOG_STATE_MAX_ENTRIES = Math.max(100, readEnv("SLOW_QUERY_LOG_STATE_MAX_ENTRIES"));
const SLOW_QUERY_AGGREGATE_MAX_ENTRIES = Math.max(100, readEnv("SLOW_QUERY_AGGREGATE_MAX_ENTRIES"));
const SLOW_QUERY_LOG_IGNORE_KEYS = new Set(
  (readEnv("SLOW_QUERY_LOG_IGNORE") || "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
);

const slowQueryLogStates = new Map<string, SlowQueryLogState>();
const slowQueryAggregates = new Map<string, SlowQueryAggregate>();
let topNFlushTimer: NodeJS.Timeout | null = null;
let statesCleanupTimer: NodeJS.Timeout | null = null;

function getQueryKey(model: string | undefined, operation: string): string {
  return `${model ?? "Raw"}.${operation}`;
}

/**
 * 從 raw SQL 的 args 萃取靜態 SQL 指紋，讓慢查詢 log
 * 能歸因到哪一句。只取靜態字串片段（Prisma.Sql 的 strings／
 * tagged template 的 strings），參數值永遠不進指紋；引號字面值
 * 換成 ?。Prisma.join 產生的 IN 清單與多列 VALUES 長度每次不同，
 * 雜湊前把重複佔位群組摺疊成一個，否則同形狀查詢每次 hash 都
 * 不同、節流與 Top-N 聚合失效。hash 用摺疊後全文計算（前 160
 * 字相同的不同查詢不能撞在一起），log 文字才截斷。
 */
export function extractSqlFingerprint(args: unknown): { hash: string; text: string } | undefined {
  let staticText: string | undefined;
  if (typeof args === "string") {
    staticText = args;
  } else if (Array.isArray(args) && Array.isArray(args[0])) {
    staticText = (args[0] as unknown[]).map(String).join("?");
  } else if (
    args !== null &&
    typeof args === "object" &&
    Array.isArray((args as { strings?: unknown }).strings)
  ) {
    staticText = (args as { strings: unknown[] }).strings.map(String).join("?");
  }
  if (!staticText || staticText.trim().length === 0) {
    return undefined;
  }

  const normalized = staticText
    .replace(/'(?:[^']|'')*'/g, "'?'")
    .replace(/\s+/g, " ")
    .replace(/\(\s*\?/g, "(?")
    .replace(/\?\s*\)/g, "?)")
    .replace(/\s*,\s*/g, ", ")
    // 多列 VALUES：(?, ?), (?, ?), ... 摺疊成一組
    .replace(/(\(\?(?:, \?)*\))(?:, \1)+/g, "$1")
    // IN (?, ?, ...) 摺疊成長度無關的形狀
    .replace(/\bIN \(\?(?:, \?)*\)/gi, "IN (?)")
    .trim();

  return {
    hash: createHash("sha256").update(normalized).digest("hex").slice(0, 8),
    text: normalized.length > 160 ? `${normalized.slice(0, 160)}…` : normalized,
  };
}

/**
 * 完整 key = 基底（Model.operation）+ raw SQL hash + label。
 * label 不取代指紋：同一 label 內多句 SQL 靠 hash 分開。
 */
export function buildSlowQueryKey(info: {
  model: string | undefined;
  operation: string;
  label?: string;
  sqlHash?: string;
}): string {
  let key = getQueryKey(info.model, info.operation);
  if (info.sqlHash) {
    key += `#${info.sqlHash}`;
  }
  if (info.label) {
    key += `[${info.label}]`;
  }
  return key;
}

/**
 * IGNORE 同時比對基底 key、hash key 與完整 key，既有
 * `Raw.$queryRaw`／`User.findMany` 設定不會因加了 hash/label
 * 靜默失效。
 */
function isIgnored(info: {
  model: string | undefined;
  operation: string;
  label?: string;
  sqlHash?: string;
}): boolean {
  if (SLOW_QUERY_LOG_IGNORE_KEYS.size === 0) {
    return false;
  }
  const base = getQueryKey(info.model, info.operation);
  if (SLOW_QUERY_LOG_IGNORE_KEYS.has(base)) {
    return true;
  }
  if (info.sqlHash && SLOW_QUERY_LOG_IGNORE_KEYS.has(`${base}#${info.sqlHash}`)) {
    return true;
  }
  return SLOW_QUERY_LOG_IGNORE_KEYS.has(buildSlowQueryKey(info));
}

function recordSlowQueryAggregate(info: SlowQueryInfo): void {
  const { model, operation, duration } = info;
  const queryKey = buildSlowQueryKey(info);
  if (isIgnored(info)) {
    return;
  }

  const current = slowQueryAggregates.get(queryKey);
  if (!current) {
    if (slowQueryAggregates.size >= SLOW_QUERY_AGGREGATE_MAX_ENTRIES) {
      const oldestKey = slowQueryAggregates.keys().next().value;
      if (oldestKey) {
        slowQueryAggregates.delete(oldestKey);
      }
    }

    slowQueryAggregates.set(
      queryKey,
      omitUndefined<SlowQueryAggregate>({
        model,
        operation,
        label: info.label,
        sqlFingerprint: info.sqlFingerprint,
        count: 1,
        maxDuration: duration,
        totalDuration: duration,
        lastDuration: duration,
      })
    );
    return;
  }

  current.count += 1;
  current.maxDuration = Math.max(current.maxDuration, duration);
  current.totalDuration += duration;
  current.lastDuration = duration;
  slowQueryAggregates.delete(queryKey);
  slowQueryAggregates.set(queryKey, current);
}

function flushTopNSlowQueries(): void {
  if (slowQueryAggregates.size === 0) {
    return;
  }

  const rows = Array.from(slowQueryAggregates.entries())
    .map(([queryKey, row]) => ({
      queryKey,
      ...(row.label ? { label: row.label } : {}),
      ...(row.sqlFingerprint ? { sqlFingerprint: row.sqlFingerprint } : {}),
      count: row.count,
      maxDuration: row.maxDuration,
      avgDuration: Math.round(row.totalDuration / row.count),
      lastDuration: row.lastDuration,
    }))
    .sort((a, b) => {
      if (b.maxDuration !== a.maxDuration) {
        return b.maxDuration - a.maxDuration;
      }
      return b.count - a.count;
    })
    .slice(0, SLOW_QUERY_TOP_N);

  logger.warn(
    "SlowQuery",
    `Top ${SLOW_QUERY_TOP_N} slow queries in last ${Math.round(
      SLOW_QUERY_TOP_N_WINDOW_MS / 1000
    )}s`,
    {
      mode: "top-n",
      topQueries: rows,
    }
  );

  slowQueryAggregates.clear();
}

function cleanupSlowQueryLogStates(now = Date.now()): void {
  if (slowQueryLogStates.size === 0) {
    return;
  }

  for (const [queryKey, state] of slowQueryLogStates.entries()) {
    if (now - state.lastSeenAt > SLOW_QUERY_LOG_STATE_TTL_MS) {
      slowQueryLogStates.delete(queryKey);
    }
  }
}

function ensureStatesCleanupTimer(): void {
  if (statesCleanupTimer) {
    return;
  }

  statesCleanupTimer = setInterval(() => {
    cleanupSlowQueryLogStates();
  }, SLOW_QUERY_LOG_STATE_TTL_MS);

  if (statesCleanupTimer.unref) {
    statesCleanupTimer.unref();
  }
}

function ensureTopNFlushTimer(): void {
  if (SLOW_QUERY_TOP_N <= 0 || topNFlushTimer) {
    return;
  }

  const intervalMs = Math.max(1000, SLOW_QUERY_TOP_N_WINDOW_MS);
  topNFlushTimer = setInterval(() => {
    flushTopNSlowQueries();
  }, intervalMs);

  if (topNFlushTimer.unref) {
    topNFlushTimer.unref();
  }
}

function logSlowQueryWithThrottle(info: SlowQueryInfo): void {
  const { model, operation, duration } = info;
  const queryKey = buildSlowQueryKey(info);

  if (isIgnored(info)) {
    return;
  }
  const attribution = {
    ...(info.label ? { label: info.label } : {}),
    ...(info.sqlHash ? { sqlHash: info.sqlHash } : {}),
    ...(info.sqlFingerprint ? { sqlFingerprint: info.sqlFingerprint } : {}),
  };

  const now = Date.now();
  cleanupSlowQueryLogStates(now);
  const current = slowQueryLogStates.get(queryKey);

  if (!current || now - current.lastLoggedAt >= SLOW_QUERY_LOG_THROTTLE_MS) {
    if (current && current.suppressedCount > 0) {
      logger.warn("SlowQuery", `${queryKey} suppressed ${current.suppressedCount} repeated logs`, {
        model,
        action: operation,
        ...attribution,
        suppressedCount: current.suppressedCount,
        maxSuppressedDuration: current.maxSuppressedDuration,
      });
    }

    logger.warn("SlowQuery", `${queryKey} took ${duration}ms`, {
      model,
      action: operation,
      ...attribution,
      duration,
    });

    slowQueryLogStates.set(queryKey, {
      lastLoggedAt: now,
      lastSeenAt: now,
      suppressedCount: 0,
      maxSuppressedDuration: duration,
    });

    if (slowQueryLogStates.size > SLOW_QUERY_LOG_STATE_MAX_ENTRIES) {
      const oldestKey = slowQueryLogStates.keys().next().value;
      if (oldestKey) {
        slowQueryLogStates.delete(oldestKey);
      }
    }

    return;
  }

  current.suppressedCount += 1;
  current.lastSeenAt = now;
  current.maxSuppressedDuration = Math.max(current.maxSuppressedDuration, duration);
  slowQueryLogStates.delete(queryKey);
  slowQueryLogStates.set(queryKey, current);
}

declare global {
  // Avoid duplicate middleware in dev
  var slowQueryLoggerInitialized: boolean | undefined;
}

export function setupSlowQueryLogger(prisma: PrismaClient, thresholdMs = 1000): PrismaClient {
  ensureTopNFlushTimer();
  ensureStatesCleanupTimer();

  if (global.slowQueryLoggerInitialized) {
    return prisma;
  }
  global.slowQueryLoggerInitialized = true;

  const prismaWithExtension = prisma as unknown as {
    $extends?: (extension: unknown) => unknown;
  };

  if (typeof prismaWithExtension.$extends !== "function") {
    logger.warn("SlowQuery", "Prisma extension not supported in this runtime");
    return prisma;
  }

  const extended = prismaWithExtension.$extends({
    name: "slow-query-logger",
    // 改用頂層 $allOperations。$allModels 不涵蓋 model 為 $none 的
    // raw 查詢（$queryRaw / $executeRaw 等），導致慢查詢 log 與 DB 指標看不到 raw SQL。
    query: {
      async $allOperations({
        model,
        operation,
        args,
        query,
      }: {
        model?: string;
        operation: string;
        args: unknown;
        query: (args: unknown) => Promise<unknown>;
      }) {
        const before = Date.now();
        // 在查詢開始前捕捉 label（呼叫端 context 內）。
        const label = getQueryLabel();
        // 計時放 finally，失敗（含逾時）的查詢同樣計入指標與慢查詢 log
        try {
          return await query(args);
        } finally {
          const duration = Date.now() - before;

          recordQueryDuration(duration);

          if (duration >= thresholdMs) {
            // 指紋只在慢查詢時才算，不拖慢正常查詢。
            // model 為 undefined 才是 raw SQL；一般 model 查詢
            // args 是查詢物件、沒有靜態 SQL 可萃取。
            const fingerprint = model === undefined ? extractSqlFingerprint(args) : undefined;
            const info: SlowQueryInfo = omitUndefined<SlowQueryInfo>({
              model,
              operation,
              duration,
              label,
              sqlHash: fingerprint?.hash,
              sqlFingerprint: fingerprint?.text,
            });
            if (SLOW_QUERY_TOP_N > 0) {
              recordSlowQueryAggregate(info);
            } else {
              logSlowQueryWithThrottle(info);
            }
          }
        }
      },
    },
  });

  return extended as PrismaClient;
}
