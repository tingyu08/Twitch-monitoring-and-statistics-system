/**
 * EventSub Middleware
 * Twitch EventSub Webhook 簽名驗證中間件
 *
 * Story 3.3: 定時資料抓取與 EventSub 整合
 */

import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { logger } from "../utils/logger";

// Twitch EventSub 訊息類型
export const EVENTSUB_MESSAGE_TYPE = {
  NOTIFICATION: "notification",
  VERIFICATION: "webhook_callback_verification",
  REVOCATION: "revocation",
} as const;

// Twitch EventSub Headers
const TWITCH_MESSAGE_ID = "twitch-eventsub-message-id";
const TWITCH_MESSAGE_TIMESTAMP = "twitch-eventsub-message-timestamp";
const TWITCH_MESSAGE_SIGNATURE = "twitch-eventsub-message-signature";
const TWITCH_MESSAGE_TYPE = "twitch-eventsub-message-type";

// 簽名前綴
const HMAC_PREFIX = "sha256=";

// 時間戳有效期 (10 分鐘，防重放攻擊)
const MAX_TIMESTAMP_AGE_MS = 10 * 60 * 1000;

// 未來時間戳的容許誤差（Twitch 伺服器與本機的時鐘誤差）
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

// 去重表容量上限（只寫入驗簽通過的 id，攻擊者撐不爆；純粹是防禦性上限）
const MAX_SEEN_MESSAGE_IDS = 10000;

/**
 * 已驗證過的 EventSub message-id（去重用）。
 *
 * Twitch 官方本來就說會重送、要接收端自己用 message-id 去重。Map 依插入
 * 順序排列，超過上限時淘汰最舊的。部署是單台 VPS，所以 in-memory 去重在
 * 目前部署下是正確的；多實例部署時要改成 Redis `SET NX EX`。
 */
const seenMessageIds = new Map<string, number>();

/** 清掉去重表（測試用）。 */
export function clearSeenEventSubMessageIds(): void {
  seenMessageIds.clear();
}

/** 刪掉已過期的去重記錄，並在超過上限時淘汰最舊的。 */
function pruneSeenMessageIds(now: number): void {
  for (const [id, expiry] of seenMessageIds) {
    if (expiry <= now) {
      seenMessageIds.delete(id);
    }
  }
  while (seenMessageIds.size >= MAX_SEEN_MESSAGE_IDS) {
    const oldest = seenMessageIds.keys().next();
    if (oldest.done) {
      break;
    }
    seenMessageIds.delete(oldest.value);
  }
}

/**
 * 獲取 EventSub Secret
 */
function getSecret(): string {
  const secret = process.env.EVENTSUB_SECRET;
  if (!secret) {
    throw new Error("EVENTSUB_SECRET 環境變數未設定");
  }
  return secret;
}

/**
 * 計算 HMAC 簽名
 */
function getHmacMessage(messageId: string, timestamp: string, body: string): string {
  return messageId + timestamp + body;
}

/**
 * 計算 HMAC-SHA256 簽名
 */
function computeHmac(secret: string, message: string): string {
  return HMAC_PREFIX + crypto.createHmac("sha256", secret).update(message).digest("hex");
}

/**
 * 驗證簽名
 */
function verifySignature(expectedSignature: string, actualSignature: string): boolean {
  // 使用 timing-safe 比較防止時序攻擊
  try {
    const expected = Buffer.from(expectedSignature);
    const actual = Buffer.from(actualSignature);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/**
 * 驗證時間戳 (防重放攻擊)
 * 第 3 輪審查 L2：以前只檢查「不超過 10 分鐘前」，未來的時間戳（差值是負數）
 * 直接通過；非法字串算出 NaN 時是靠 `NaN <= x` 為 false 才擋下。現在明確寫
 * 出兩個條件：必須是有限數字、且不能比現在晚超過容許誤差。
 */
function verifyTimestamp(timestamp: string): boolean {
  const messageTime = new Date(timestamp).getTime();
  const now = Date.now();
  if (!Number.isFinite(messageTime)) {
    return false;
  }
  if (messageTime > now + MAX_FUTURE_SKEW_MS) {
    return false;
  }
  return now - messageTime <= MAX_TIMESTAMP_AGE_MS;
}

/**
 * EventSub 驗證中間件
 * 驗證 Twitch Webhook 請求的 HMAC 簽名
 */
export function verifyEventSubSignature(req: Request, res: Response, next: NextFunction): void {
  try {
    // 獲取必要的 headers
    const messageId = req.headers[TWITCH_MESSAGE_ID] as string;
    const timestamp = req.headers[TWITCH_MESSAGE_TIMESTAMP] as string;
    const signature = req.headers[TWITCH_MESSAGE_SIGNATURE] as string;
    const messageType = req.headers[TWITCH_MESSAGE_TYPE] as string;

    // 檢查是否有必要的 headers
    if (!messageId || !timestamp || !signature) {
      logger.warn("EventSub", "缺少必要的 headers");
      res.status(403).json({ error: "Missing required headers" });
      return;
    }

    // 驗證時間戳
    if (!verifyTimestamp(timestamp)) {
      logger.warn("EventSub", "時間戳過期或無效");
      res.status(403).json({ error: "Timestamp expired" });
      return;
    }

    // 使用原始 body 驗簽，避免 JSON re-stringify 改變格式造成簽名不一致
    // 第 3 輪審查 L2：沒有 rawBody 時直接拒絕，不再 fallback 到
    // JSON.stringify(req.body)——Twitch 原始 bytes 裡的 `\u` 跳脫、`1.0`
    // 這種數字寫法、超過 2^53 的整數、重複的 key，re-serialize 後都會變；
    // Twitch 送的是緊湊 JSON，大多數時候剛好相符，正好把 bug 藏起來。
    // app.ts 已讓 /eventsub 路徑跳過全域解析器，所以合法請求一定有 rawBody。
    // rawBody 可能是字串（router 層的 verify 存 buf.toString()）或 Buffer
    //（其他 verify 回呼直接存 buf），兩種都接受。
    const rawBodyValue = (req as Request & { rawBody?: string | Buffer }).rawBody;
    const rawBody =
      typeof rawBodyValue === "string"
        ? rawBodyValue
        : Buffer.isBuffer(rawBodyValue)
          ? rawBodyValue.toString()
          : undefined;
    if (typeof rawBody !== "string") {
      logger.warn("EventSub", "缺少原始 body，無法驗證簽名");
      res.status(403).json({ error: "Missing raw body" });
      return;
    }

    // 計算預期的簽名
    const secret = getSecret();
    const hmacMessage = getHmacMessage(messageId, timestamp, rawBody);
    const expectedSignature = computeHmac(secret, hmacMessage);

    // 驗證簽名
    if (!verifySignature(signature, expectedSignature)) {
      logger.warn("EventSub", "簽名驗證失敗");
      res.status(403).json({ error: "Invalid signature" });
      return;
    }

    // 去重：同一個 message-id 在接受窗口內重送時回 204（不是 403）。
    // Twitch 官方本來就說會重送；回 403 會被算成投遞失敗，累積下來訂閱
    // 會被撤銷（notification_failures_exceeded）。過期時間用訊息本身的
    // 時間算（messageTime + 10 分鐘），才能涵蓋整個接受窗口。
    const messageTime = new Date(timestamp).getTime();
    const expiry = messageTime + MAX_TIMESTAMP_AGE_MS;
    const now = Date.now();
    pruneSeenMessageIds(now);
    if (seenMessageIds.has(messageId)) {
      logger.info("EventSub", `重複的訊息已去重 [${messageId}]`);
      res.status(204).send();
      return;
    }
    seenMessageIds.set(messageId, expiry);
    // handler 回 5xx 時把 id 移除，否則 Twitch 用同一個 message-id 重試
    // 時會被擋掉，事件就永久遺失。
    res.on("finish", () => {
      if (res.statusCode >= 500) {
        seenMessageIds.delete(messageId);
      }
    });

    // 將 message type 附加到 request 物件
    (req as EventSubRequest).eventsubMessageType = messageType;

    logger.info("EventSub", `簽名驗證成功 [${messageType}]`);
    next();
  } catch (error) {
    logger.error("EventSub", "驗證錯誤:", error);
    res.status(500).json({ error: "Internal server error" });
  }
}

/**
 * 擴展的 Request 類型
 */
export interface EventSubRequest extends Request {
  eventsubMessageType?: string;
  body: Record<string, unknown>;
}
