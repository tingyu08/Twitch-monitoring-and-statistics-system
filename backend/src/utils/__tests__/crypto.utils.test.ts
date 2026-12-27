/**
 * crypto.utils.ts 單元測試
 *
 * 測試範圍：
 * - encryptToken：成功加密、金鑰未設定拋出錯誤、金鑰長度不符拋出錯誤
 * - decryptToken：成功解密、無效資料拋出錯誤、篡改資料拋出錯誤
 */

jest.mock("../logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("crypto", () => ({
  ...jest.requireActual("crypto"),
  randomBytes: jest.requireActual("crypto").randomBytes,
  createCipheriv: jest.requireActual("crypto").createCipheriv,
  createDecipheriv: jest.requireActual("crypto").createDecipheriv,
}));

import crypto from "crypto";
import { logger } from "../logger";
import {
  encryptToken,
  decryptToken,
  getCurrentKeyFingerprint,
  isEncryptedWithCurrentKey,
  parseCiphertextFingerprint,
  isCiphertextKeyKnown,
} from "../crypto.utils";

// setupTests.ts 已設定 VIEWER_TOKEN_ENCRYPTION_KEY = 'dGVzdC1lbmNyeXB0aW9uLWtleS0zMi1ieXRlcyEhISE='
// 這是 32 bytes base64 金鑰

describe("encryptToken", () => {
  it("應對 token 進行加密並回傳帶版本前綴的密文", () => {
    const token = "my-secret-access-token";
    const encrypted = encryptToken(token);
    expect(typeof encrypted).toBe("string");
    expect(encrypted).not.toBe(token);
    // v1:<金鑰指紋 8 碼>:<base64 本體>
    expect(encrypted).toMatch(/^v1:[0-9a-f]{8}:[A-Za-z0-9+/]+=*$/);
    expect(parseCiphertextFingerprint(encrypted)).toBe(getCurrentKeyFingerprint());
    expect(isEncryptedWithCurrentKey(encrypted)).toBe(true);
  });

  it("相同 token 每次加密結果應不同（因 IV 隨機）", () => {
    const token = "same-token";
    const enc1 = encryptToken(token);
    const enc2 = encryptToken(token);
    expect(enc1).not.toBe(enc2);
  });

  it("未設定 VIEWER_TOKEN_ENCRYPTION_KEY 時應拋出錯誤", () => {
    const original = process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    expect(() => encryptToken("token")).toThrow("Token encryption failed");
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = original;
  });

  it("金鑰長度不正確時應拋出錯誤", () => {
    const original = process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    // 設定非 32 bytes 的 base64 key
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = Buffer.from("short-key").toString("base64");
    expect(() => encryptToken("token")).toThrow("Token encryption failed");
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = original;
  });

  it("非 Error 例外時應記錄 UnknownError 並包裝錯誤", () => {
    const spy = jest.spyOn(crypto, "createCipheriv").mockImplementation(() => {
      throw "boom";
    });

    expect(() => encryptToken("token")).toThrow("Token encryption failed");
    expect(logger.error).toHaveBeenCalledWith("AUTH", "encryptToken failed: UnknownError");
    spy.mockRestore();
  });
});

describe("decryptToken", () => {
  it("應正確解密已加密的 token", () => {
    const original = "my-secret-refresh-token-12345";
    const encrypted = encryptToken(original);
    const decrypted = decryptToken(encrypted);
    expect(decrypted).toBe(original);
  });

  it("應處理包含特殊字元的 token", () => {
    const original = "token!@#$%^&*()_+-={}|[]\\:\";'<>?,./`~";
    const encrypted = encryptToken(original);
    const decrypted = decryptToken(encrypted);
    expect(decrypted).toBe(original);
  });

  it("應處理 Unicode 字元的 token", () => {
    const original = "token-with-unicode-繁體中文-🎮";
    const encrypted = encryptToken(original);
    const decrypted = decryptToken(encrypted);
    expect(decrypted).toBe(original);
  });

  it("無效的加密資料應拋出錯誤", () => {
    expect(() => decryptToken("invalid-base64-data!!!")).toThrow("Token decryption failed");
  });

  it("篡改加密資料後應拋出錯誤（GCM 完整性驗證）", () => {
    const token = "original-token";
    const encrypted = encryptToken(token);
    // 修改加密資料的中間部分
    const tampered = encrypted.slice(0, 20) + "AAAA" + encrypted.slice(24);
    expect(() => decryptToken(tampered)).toThrow("Token decryption failed");
  });

  it("未設定金鑰時解密應拋出錯誤", () => {
    const encrypted = encryptToken("some-token");
    const original = process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    expect(() => decryptToken(encrypted)).toThrow("Token decryption failed");
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = original;
  });

  it("非 Error 解密例外時應記錄 UnknownError 並包裝錯誤", () => {
    const spy = jest.spyOn(crypto, "createDecipheriv").mockImplementation(() => {
      throw "boom";
    });

    expect(() => decryptToken("abcd")).toThrow("Token decryption failed");
    expect(logger.error).toHaveBeenCalledWith("AUTH", "decryptToken failed: UnknownError");
    spy.mockRestore();
  });
});

// 版本前綴與雙金鑰
describe("金鑰輪換", () => {
  const OLD_KEY = Buffer.alloc(32, 1).toString("base64");
  const NEW_KEY = Buffer.alloc(32, 2).toString("base64");
  let savedKey: string | undefined;
  let savedPrevious: string | undefined;

  beforeEach(() => {
    savedKey = process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    savedPrevious = process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    else process.env.VIEWER_TOKEN_ENCRYPTION_KEY = savedKey;
    if (savedPrevious === undefined) delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    else process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = savedPrevious;
  });

  /** 以舊格式（無前綴）手工組密文，模擬部署前存量。 */
  function legacyEncrypt(token: string, keyBase64: string): string {
    const key = Buffer.from(keyBase64, "base64");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
  }

  it("舊格式密文（無前綴）在同金鑰下仍可解密", () => {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = OLD_KEY;
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    const legacy = legacyEncrypt("legacy-token", OLD_KEY);
    expect(parseCiphertextFingerprint(legacy)).toBeNull();
    expect(isEncryptedWithCurrentKey(legacy)).toBe(false);
    expect(decryptToken(legacy)).toBe("legacy-token");
  });

  it("輪換後：舊密文靠 PREVIOUS 解密、新密文用新金鑰", () => {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = OLD_KEY;
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    const oldCiphertext = encryptToken("old-token");
    const legacyCiphertext = legacyEncrypt("legacy-token", OLD_KEY);

    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = NEW_KEY;
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = OLD_KEY;
    expect(decryptToken(oldCiphertext)).toBe("old-token");
    expect(decryptToken(legacyCiphertext)).toBe("legacy-token");
    expect(isEncryptedWithCurrentKey(oldCiphertext)).toBe(false);

    const newCiphertext = encryptToken("new-token");
    expect(isEncryptedWithCurrentKey(newCiphertext)).toBe(true);
    expect(decryptToken(newCiphertext)).toBe("new-token");
  });

  it("移除 PREVIOUS 後舊密文不可解、新密文不受影響", () => {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = OLD_KEY;
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    const oldCiphertext = encryptToken("old-token");

    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = NEW_KEY;
    const newCiphertext = encryptToken("new-token");
    expect(() => decryptToken(oldCiphertext)).toThrow("Token decryption failed");
    expect(decryptToken(newCiphertext)).toBe("new-token");
  });

  it("PREVIOUS 格式錯誤不影響現行金鑰加解密", () => {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = NEW_KEY;
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = Buffer.from("short").toString("base64");
    const ciphertext = encryptToken("token");
    expect(decryptToken(ciphertext)).toBe("token");
  });

  it("指紋前綴被改仍靠 GCM 雙試解密，不誤解", () => {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = NEW_KEY;
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    const ciphertext = encryptToken("token");
    const relabeled = ciphertext.replace(/^v1:[0-9a-f]{8}:/, "v1:00000000:");
    expect(decryptToken(relabeled)).toBe("token");
    expect(isEncryptedWithCurrentKey(relabeled)).toBe(false);
  });
});

// 殺 parseKey/getPreviousKey 存活突變——錯誤訊息、
// PREVIOUS 格式錯誤不影響現行金鑰、舊金鑰密文靠 PREVIOUS 解密。
describe("金鑰解析與輪換（AEN mutation 補強）", () => {
  const originalKey = process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
  const originalPrevious = process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;

  afterEach(() => {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = originalKey;
    if (originalPrevious === undefined) {
      delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    } else {
      process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = originalPrevious;
    }
  });

  it("未設定現行金鑰時 getCurrentKeyFingerprint 拋含 env 名的錯誤", () => {
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    expect(() => getCurrentKeyFingerprint()).toThrow("VIEWER_TOKEN_ENCRYPTION_KEY is not set");
  });

  it("現行金鑰非 32 bytes 時拋含 env 名與長度要求的錯誤", () => {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = Buffer.from("short").toString("base64");
    expect(() => getCurrentKeyFingerprint()).toThrow(
      "VIEWER_TOKEN_ENCRYPTION_KEY must be 32 bytes (base64-encoded)"
    );
  });

  it("PREVIOUS 格式錯誤不影響現行金鑰加解密", () => {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = Buffer.from("bad").toString("base64");
    const encrypted = encryptToken("roundtrip-token");
    expect(decryptToken(encrypted)).toBe("roundtrip-token");
  });

  it("isCiphertextKeyKnown 分辨自己金鑰的損壞密文與未知金鑰", () => {
    const ciphertext = encryptToken("token");
    expect(isCiphertextKeyKnown(ciphertext)).toBe(true);
    // 指紋不符（缺前任金鑰或金鑰設錯）與無前綴舊格式都算未知
    expect(isCiphertextKeyKnown(ciphertext.replace(/^v1:[0-9a-f]{8}:/, "v1:00000000:"))).toBe(
      false
    );
    expect(isCiphertextKeyKnown("legacy-base64-body")).toBe(false);
    // 前任金鑰的密文也算已知
    const oldKey = Buffer.alloc(32, 7).toString("base64");
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = oldKey;
    const oldCiphertext = encryptToken("legacy-token");
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = originalKey;
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = oldKey;
    expect(isCiphertextKeyKnown(oldCiphertext)).toBe(true);
    // 現行金鑰讀不到時回 false 不拋錯
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    expect(isCiphertextKeyKnown(ciphertext)).toBe(false);
  });

  it("舊金鑰密文在輪換後靠 PREVIOUS 解密，且指紋判定為非現行", () => {
    const oldKey = Buffer.alloc(32, 7).toString("base64");
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = oldKey;
    const oldCiphertext = encryptToken("legacy-token");
    // 輪換：新金鑰上線、舊金鑰退到 PREVIOUS
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = originalKey;
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = oldKey;
    expect(isEncryptedWithCurrentKey(oldCiphertext)).toBe(false);
    expect(decryptToken(oldCiphertext)).toBe("legacy-token");
  });

  it("無前綴舊格式密文仍可解密、指紋解析回 null", () => {
    const encrypted = encryptToken("plain-body-token");
    const body = encrypted.split(":").slice(2).join(":");
    expect(parseCiphertextFingerprint(body)).toBeNull();
    expect(decryptToken(body)).toBe("plain-body-token");
  });
});
