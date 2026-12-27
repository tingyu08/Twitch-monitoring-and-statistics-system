import crypto from "crypto";
import { logger } from "./logger";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // GCM 建議 12 bytes
const AUTH_TAG_LENGTH = 16;

// 密文帶版本前綴，換金鑰不再讓所有 token 失效。
// 格式：`v1:<keyFingerprint>:<base64(iv|authTag|ciphertext)>`，
// fingerprint = sha256(金鑰) hex 前 8 碼，由金鑰推導、不需人工編號
// （人工 KEY_ID 換鑰忘改號會讓同版本對應兩把金鑰）。
// 無前綴的舊密文（base64 本體）仍可解密，向後相容。
// 金鑰輪換流程：
// 1. VIEWER_TOKEN_ENCRYPTION_KEY 設新金鑰、
//    VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS 設舊金鑰，重建容器
//    （新寫入用新金鑰，舊密文靠 PREVIOUS 解密）。
// 2. 跑重加密腳本把存量密文換成新金鑰：
//    node backend/dist/scripts/reencrypt-tokens.js --apply
//    再 dry-run 確認殘留為 0。
// 3. 移除 PREVIOUS，重建容器。
// 注意：舊 DB 備份仍需舊金鑰才能解；金鑰外洩時重加密不夠，
// 還必須撤銷 Twitch token 本身。

interface EncryptionKey {
  key: Buffer;
  fingerprint: string;
}

function parseKey(
  envName: string,
  keyBase64: string | undefined,
  required: boolean
): EncryptionKey | null {
  if (!keyBase64) {
    if (required) {
      throw new Error(`${envName} is not set`);
    }
    return null;
  }
  const key = Buffer.from(keyBase64, "base64");
  if (key.length !== 32) {
    throw new Error(`${envName} must be 32 bytes (base64-encoded)`);
  }
  const fingerprint = crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
  return { key, fingerprint };
}

function getCurrentKey(): EncryptionKey {
  // Use process.env directly to avoid importing config module in dynamic import scenarios
  return parseKey(
    "VIEWER_TOKEN_ENCRYPTION_KEY",
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY,
    true
  ) as EncryptionKey;
}

function getPreviousKey(): EncryptionKey | null {
  // PREVIOUS 格式錯誤不可影響現行金鑰的加解密：解析失敗只當未設定，
  // 真正需要它解密的舊密文會在 decryptToken 以失敗呈現。
  try {
    return parseKey(
      "VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS",
      process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS,
      false
    );
  } catch {
    return null;
  }
}

/** 現行金鑰指紋（重加密腳本分類存量密文用）。 */
export function getCurrentKeyFingerprint(): string {
  return getCurrentKey().fingerprint;
}

const VERSIONED_CIPHERTEXT = /^v1:([0-9a-f]{8}):(.+)$/s;

/**
 * 解析密文版本前綴。舊格式（無前綴）回傳 null；
 * 帶前綴回傳其金鑰指紋。供重加密腳本判斷是否需重加密。
 */
export function parseCiphertextFingerprint(encrypted: string): string | null {
  const match = VERSIONED_CIPHERTEXT.exec(encrypted);
  return match?.[1] ?? null;
}

/** 密文是否已由現行金鑰加密（帶前綴且指紋相符）。 */
export function isEncryptedWithCurrentKey(encrypted: string): boolean {
  return parseCiphertextFingerprint(encrypted) === getCurrentKeyFingerprint();
}

/**
 * 密文的金鑰指紋是否屬於現行或前任金鑰。解密失敗時用來分辨
 * 「該列損壞」（指紋是我們自己的金鑰、內容卻解不開）與
 * 「金鑰設定問題」（指紋不符或無前綴舊格式，可能是缺了
 * 前任金鑰或金鑰設錯）：前者可標失效，後者標了會在修好
 * 金鑰後也救不回來。金鑰本身讀不到時回 false，不拋錯。
 */
export function isCiphertextKeyKnown(encrypted: string): boolean {
  const fingerprint = parseCiphertextFingerprint(encrypted);
  if (!fingerprint) return false;
  try {
    if (fingerprint === getCurrentKey().fingerprint) return true;
  } catch {
    return false;
  }
  return fingerprint === getPreviousKey()?.fingerprint;
}

export function encryptToken(token: string): string {
  try {
    const { key, fingerprint } = getCurrentKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const body = Buffer.concat([iv, authTag, encrypted]).toString("base64");
    return `v1:${fingerprint}:${body}`;
  } catch (error) {
    // Security Fix: 避免日誌洩漏敏感資訊（如密鑰、token 內容）
    // 只記錄錯誤類型，不記錄完整 error 物件或 token
    const errorName = error instanceof Error ? error.name : "UnknownError";
    logger.error("AUTH", `encryptToken failed: ${errorName}`);
    throw new Error("Token encryption failed");
  }
}

function decryptWithKey(key: Buffer, bodyBase64: string): string {
  const data = Buffer.from(bodyBase64, "base64");
  if (data.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Ciphertext too short");
  }
  const iv = data.subarray(0, IV_LENGTH);
  const authTag = data.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = data.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

export function decryptToken(encrypted: string): string {
  try {
    const match = VERSIONED_CIPHERTEXT.exec(encrypted);
    const body = match?.[2] ?? encrypted;
    const current = getCurrentKey();
    const previous = getPreviousKey();
    // 依指紋把相符的金鑰排前面；其餘仍試（GCM tag 擋錯鑰，
    // 指紋碰撞或前綴被改都不會誤解）。舊格式無指紋，先現行後前任。
    const candidates = [current, previous].filter(
      (entry): entry is EncryptionKey => entry !== null
    );
    if (match) {
      candidates.sort((a, b) =>
        a.fingerprint === match[1] ? -1 : b.fingerprint === match[1] ? 1 : 0
      );
    }
    let lastError: unknown = null;
    for (const candidate of candidates) {
      try {
        return decryptWithKey(candidate.key, body);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("No decryption key available");
  } catch (error) {
    // Security Fix: 避免日誌洩漏敏感資訊（如密鑰、加密內容）
    // 只記錄錯誤類型，不記錄完整 error 物件或加密資料。
    // 兩把金鑰都失敗才記 log，避免輪換期間舊密文先試現行鑰的噪音。
    const errorName = error instanceof Error ? error.name : "UnknownError";
    logger.error("AUTH", `decryptToken failed: ${errorName}`);
    throw new Error("Token decryption failed");
  }
}
