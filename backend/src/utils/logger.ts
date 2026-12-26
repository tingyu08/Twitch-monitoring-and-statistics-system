/**
 * Simple logger utility for backend
 * Provides environment-aware logging with consistent formatting
 */
import { readEnv } from "../config/env-schema";
import { getRequestId } from "./request-context";

type LogLevel = "debug" | "info" | "warn" | "error";
type LogFormat = "text" | "json";

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function parseLogLevel(value?: string): LogLevel | null {
  if (!value) {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error"
  ) {
    return normalized;
  }

  return null;
}

// 第 6 輪審查 DK：Twurple 的 HttpStatusCodeError message/stack 會帶完整請求 URL，
// token 端點的 query string 內含 client_secret / refresh_token 明文。所有 Error
// message/stack 與字串參數統一遮罩後才輸出。`\b` 避免誤遮 statusCode= 這類欄位。
const SECRET_QUERY_PARAM_PATTERN = /\b(client_secret|refresh_token|access_token|code)=[^&\s]+/gi;
// QN：JSON 格式與 Bearer 格式也要遮
const SECRET_JSON_PATTERN =
  /("(?:client_secret|refresh_token|access_token|code|token|password|secret)"\s*:\s*")[^"]*(")/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

export function redactSecrets(value: string): string {
  return value
    .replace(SECRET_QUERY_PARAM_PATTERN, "$1=[REDACTED]")
    .replace(SECRET_JSON_PATTERN, "$1[REDACTED]$2")
    .replace(BEARER_PATTERN, "Bearer [REDACTED]");
}

const SECRET_KEY_PATTERN = /secret|token|password|authorization|cookie/i;

// QN：一般物件參數淺層遮罩敏感鍵名，字串值再經 redactSecrets
function redactObjectArg(arg: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(arg)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      result[key] = "[REDACTED]";
    } else if (typeof value === "string") {
      result[key] = redactSecrets(value);
    } else if (value instanceof Error) {
      // QX：巢狀 Error 走 normalizeError，避免 inspect 印出 config.headers
      result[key] = normalizeError(value, 0);
    } else {
      result[key] = value;
    }
  }
  return result;
}

// 第 6 輪審查 ED：Error 只留 name/message/stack 時，undici 的 "fetch failed"
// 真正原因（cause 內的 ECONNREFUSED 等）會被丟掉。改為白名單保留字串 code、
// 數字 status/statusCode，並遞迴正規化 cause 與 AggregateError.errors（皆經
// redactSecrets）。刻意不展開 config/request/response 等欄位，避免帶出憑證。
const MAX_ERROR_NESTING_DEPTH = 3;
const MAX_AGGREGATE_ERRORS = 5;

function normalizeError(err: Error, depth: number): Record<string, unknown> {
  const fields = err as unknown as Record<string, unknown>;
  const result: Record<string, unknown> = {
    name: err.name,
    message: redactSecrets(err.message),
    stack: err.stack === undefined ? undefined : redactSecrets(err.stack),
  };

  if (typeof fields.code === "string") {
    result.code = redactSecrets(fields.code);
  }
  for (const key of ["status", "statusCode"] as const) {
    if (typeof fields[key] === "number") {
      result[key] = fields[key];
    }
  }

  if (depth >= MAX_ERROR_NESTING_DEPTH) {
    return result;
  }

  const cause = fields.cause;
  if (cause instanceof Error) {
    result.cause = normalizeError(cause, depth + 1);
  } else if (typeof cause === "string") {
    result.cause = redactSecrets(cause);
  }

  if (Array.isArray(fields.errors)) {
    const nested = fields.errors as unknown[];
    result.errors = nested
      .slice(0, MAX_AGGREGATE_ERRORS)
      .map((item) =>
        item instanceof Error
          ? normalizeError(item, depth + 1)
          : typeof item === "string"
            ? redactSecrets(item)
            : String(item)
      );
    if (nested.length > MAX_AGGREGATE_ERRORS) {
      result.errorsTotal = nested.length;
    }
  }

  return result;
}

function normalizeLogArg(arg: unknown): unknown {
  if (arg instanceof Error) {
    return normalizeError(arg, 0);
  }

  if (typeof arg === "string") {
    return redactSecrets(arg);
  }

  if (typeof arg === "bigint") {
    return arg.toString();
  }

  if (arg !== null && typeof arg === "object" && !Array.isArray(arg)) {
    return redactObjectArg(arg as Record<string, unknown>);
  }

  return arg;
}

export class Logger {
  private isDevelopment: boolean;
  private defaultMinLevel: LogLevel;
  private categoryLevels: Map<string, LogLevel>;
  private mutedCategories: Set<string>;
  private logFormat: LogFormat;

  constructor() {
    this.isDevelopment = process.env.NODE_ENV !== "production";
    // WM：LOG_LEVEL 寬鬆正規化（trim+小寫、非法退 undefined），
    // dev/prod 預設仍在此套用；格式/覆寫/靜音同走 readEnv。
    this.defaultMinLevel = readEnv("LOG_LEVEL") || (this.isDevelopment ? "debug" : "info");
    this.categoryLevels = this.parseCategoryLevels(readEnv("LOG_LEVEL_OVERRIDES") || "");
    this.mutedCategories = new Set(
      (readEnv("LOG_MUTE_CATEGORIES") || "")
        .split(",")
        .map((category) => category.trim().toUpperCase())
        .filter((category) => category.length > 0)
    );
    this.logFormat = readEnv("LOG_FORMAT");
  }

  private parseCategoryLevels(raw: string): Map<string, LogLevel> {
    const result = new Map<string, LogLevel>();

    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .forEach((entry) => {
        const separator = entry.includes("=") ? "=" : ":";
        const [category, levelRaw] = entry.split(separator);
        const level = parseLogLevel(levelRaw);
        if (!category || !level) {
          return;
        }
        result.set(category.trim().toUpperCase(), level);
      });

    return result;
  }

  private shouldLog(level: LogLevel, category: string): boolean {
    const normalizedCategory = category.toUpperCase();
    if (this.mutedCategories.has(normalizedCategory)) {
      return false;
    }

    const minLevel = this.categoryLevels.get(normalizedCategory) || this.defaultMinLevel;
    return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[minLevel];
  }

  private log(level: LogLevel, category: string, rawMessage: string, ...args: unknown[]): void {
    if (!this.shouldLog(level, category)) {
      return;
    }
    // 第 6 輪審查 DK：呼叫端可能把 error.message 拼進訊息字串，一併遮罩。
    const message = redactSecrets(rawMessage);

    // AEJ（#64）：有 request context 時 log 帶 requestId 關聯，
    // 既有欄位不動、只加欄位。背景工作入口已清 context，不會掛錯。
    const requestId = getRequestId();

    if (this.logFormat === "json") {
      const payload = {
        timestamp: new Date().toISOString(),
        level,
        category,
        message,
        ...(requestId ? { requestId } : {}),
        context: args.map((arg) => normalizeLogArg(arg)),
      };

      const serialized = JSON.stringify(payload);
      switch (level) {
        case "debug":
          console.debug(serialized);
          return;
        case "info":
          console.info(serialized);
          return;
        case "warn":
          console.warn(serialized);
          return;
        case "error":
          console.error(serialized);
          return;
      }
    }

    const prefix = `[${level.toUpperCase()}] [${category}]${requestId ? ` [req:${requestId}]` : ""}`;
    // 第 6 輪審查 BC：text 格式也要正規化 Error。直接把原始 Error 交給
    // console 會經 util.inspect 印出自訂屬性，例如 AxiosError.config
    // 內的 Authorization header，等於把 token/密鑰寫進 log。
    const normalizedArgs = args.map((arg) => normalizeLogArg(arg));

    switch (level) {
      case "debug":
        console.debug(prefix, message, ...normalizedArgs);
        break;
      case "info":
        console.info(prefix, message, ...normalizedArgs);
        break;
      case "warn":
        console.warn(prefix, message, ...normalizedArgs);
        break;
      case "error":
        console.error(prefix, message, ...normalizedArgs);
        break;
    }
  }

  debug(category: string, message: string, ...args: unknown[]): void {
    this.log("debug", category, message, ...args);
  }

  info(category: string, message: string, ...args: unknown[]): void {
    this.log("info", category, message, ...args);
  }

  warn(category: string, message: string, ...args: unknown[]): void {
    this.log("warn", category, message, ...args);
  }

  error(category: string, message: string, ...args: unknown[]): void {
    this.log("error", category, message, ...args);
  }
}

// 導出單例
export const logger = new Logger();

// 導出特定類別的 logger
export const authLogger = {
  debug: (message: string, ...args: unknown[]) => logger.debug("AUTH", message, ...args),
  info: (message: string, ...args: unknown[]) => logger.info("AUTH", message, ...args),
  warn: (message: string, ...args: unknown[]) => logger.warn("AUTH", message, ...args),
  error: (message: string, ...args: unknown[]) => logger.error("AUTH", message, ...args),
};

export const streamerLogger = {
  debug: (message: string, ...args: unknown[]) => logger.debug("STREAMER", message, ...args),
  info: (message: string, ...args: unknown[]) => logger.info("STREAMER", message, ...args),
  warn: (message: string, ...args: unknown[]) => logger.warn("STREAMER", message, ...args),
  error: (message: string, ...args: unknown[]) => logger.error("STREAMER", message, ...args),
};

// RL：Twurple 內建 logger 會直接印 token 端點 URL（含 client_secret/
// refresh_token 明文），一律轉進自家 logger 走遮罩
export function twurpleLoggerOptions(category: string) {
  return {
    minLevel: "error" as const,
    custom: {
      log: (_level: unknown, message: string) => logger.error(category, message),
    },
  };
}
