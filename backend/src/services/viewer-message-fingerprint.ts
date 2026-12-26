import crypto from "crypto";
import { logger } from "../utils/logger";
import { readEnv } from "../config/env-schema";
import { BufferedMessage, FlushMessage } from "./viewer-message.types";

// ADM（rescore-2 #1）：自 viewer-message.repository 拆出，行為與原版完全相同。
// 訊息 fingerprint 計算與已持久化去重表。

const MESSAGE_DEDUP_TTL_MS = readEnv("VIEWER_MESSAGE_DEDUP_TTL_MS");
const MESSAGE_FINGERPRINT_MAX_SIZE = 50_000;

let cachedDedupKey: { secret: string; key: Buffer } | null = null;
function getMessageDedupKey(): Buffer {
  const secret = process.env.APP_JWT_SECRET || "dev-only-dedup-key";
  if (!cachedDedupKey || cachedDedupKey.secret !== secret) {
    cachedDedupKey = {
      secret,
      key: crypto.createHmac("sha256", secret).update("message-dedup-v1").digest(),
    };
  }
  return cachedDedupKey.key;
}

export function buildMessageFingerprint(
  message: Pick<
    BufferedMessage,
    | "viewerId"
    | "twitchUserId"
    | "channelId"
    | "channelName"
    | "messageType"
    | "messageText"
    | "timestamp"
    | "bitsAmount"
  > & { twitchMessageId?: string }
): string {
  const timestamp =
    message.timestamp instanceof Date
      ? message.timestamp.toISOString()
      : new Date(message.timestamp || 0).toISOString();

  // 有 Twitch 訊息 id 時只用 id+類型，不依本機快取狀態
  const material = message.twitchMessageId
    ? [message.twitchMessageId, message.messageType].join("|")
    : [
        message.viewerId || `twitch:${message.twitchUserId || "unknown"}`,
        message.channelId || `channel:${message.channelName || "unknown"}`,
        message.messageType,
        message.messageText,
        timestamp,
        message.bitsAmount ?? 0,
      ].join("|");

  // HMAC 而非裸 sha256。material 含聊天原文，裸雜湊
  // 可用字典還原短訊息（FM 原文不落地的殘留路徑）。key 由
  // APP_JWT_SECRET 衍生（不存 DB、跨重啟穩定、免新增 VPS 設定）
  // 衍生 key 模組層級快取，熱路徑不每則重算 HMAC
  const key = getMessageDedupKey();
  // h1: 版本前綴，讓 HD 改寫 migration 能區分
  // 新 HMAC key 與舊裸 sha256，部署與 migration 先後順序都不出錯
  return `h1:${crypto.createHmac("sha256", key).update(material).digest("hex")}`;
}

/** 已持久化訊息 fingerprint 的 TTL 去重表（原 repository 欄位與方法）。 */
export class FingerprintTracker {
  recentMessageFingerprints = new Map<string, number>();
  private fingerprintEvictionCount = 0;

  cleanupRecentFingerprints(now: number): void {
    // TTL 固定且 mark 時 delete+set，Map 順序即到期順序；掃到第一個未過期就停。
    for (const [fingerprint, expireAt] of this.recentMessageFingerprints.entries()) {
      if (expireAt > now) break;
      this.recentMessageFingerprints.delete(fingerprint);
    }
  }

  isRecentDuplicate(fingerprint: string, now: number): boolean {
    this.cleanupRecentFingerprints(now);
    const expireAt = this.recentMessageFingerprints.get(fingerprint);
    return typeof expireAt === "number" && expireAt > now;
  }

  markFingerprintPersisted(fingerprint: string, now: number): void {
    this.cleanupRecentFingerprints(now);
    this.recentMessageFingerprints.delete(fingerprint);
    this.recentMessageFingerprints.set(fingerprint, now + Math.max(60_000, MESSAGE_DEDUP_TTL_MS));
    while (this.recentMessageFingerprints.size > MESSAGE_FINGERPRINT_MAX_SIZE) {
      const oldest = this.recentMessageFingerprints.keys().next().value;
      if (!oldest) break;
      this.recentMessageFingerprints.delete(oldest);
      this.fingerprintEvictionCount += 1;
      if (this.fingerprintEvictionCount === 1 || this.fingerprintEvictionCount % 1000 === 0) {
        logger.warn(
          "ViewerMessage",
          `訊息 fingerprint 去重表已達上限 ${MESSAGE_FINGERPRINT_MAX_SIZE}，累計淘汰 ${this.fingerprintEvictionCount} 筆最舊項目`
        );
      }
    }
  }

  // 記憶體去重（AM 同批 / FM 已持久化 fingerprint）。
  // 已有 fingerprint 不重算；now 由 flushBatch 在 tx 前產生並傳入。
  dedupeBatch(resolvedBatch: BufferedMessage[], now: number): FlushMessage[] {
    const dedupedBatch: FlushMessage[] = [];
    // 同批內 fingerprint 相同也要擋（多條 IRC 連線
    // 同時收同一則訊息時，isRecentDuplicate 只擋已寫入過的）。
    const batchFingerprints = new Set<string>();
    for (const msg of resolvedBatch) {
      const fingerprint = msg.fingerprint || buildMessageFingerprint(msg);
      if (batchFingerprints.has(fingerprint) || this.isRecentDuplicate(fingerprint, now)) {
        continue;
      }
      batchFingerprints.add(fingerprint);

      dedupedBatch.push({
        ...msg,
        fingerprint,
      } as FlushMessage);
    }

    return dedupedBatch;
  }
}
