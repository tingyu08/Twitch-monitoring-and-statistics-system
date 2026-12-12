import { createHash } from "crypto";

import { hashLogId } from "../log-hash";

// 第 6 輪審查 DP：使用者識別碼要以短 hash 進 log，不留明文。
describe("hashLogId", () => {
  it("returns a short stable hash that does not contain the raw id", () => {
    const hashed = hashLogId("123456789");
    expect(hashed).toMatch(/^[0-9a-f]{10}$/);
    expect(hashed).not.toContain("123456789");
    expect(hashLogId("123456789")).toBe(hashed);
    expect(hashLogId(123456789)).toBe(hashed);
  });

  it("produces different hashes for different ids", () => {
    expect(hashLogId("viewer-a")).not.toBe(hashLogId("viewer-b"));
  });

  it("returns a placeholder for missing ids", () => {
    expect(hashLogId(null)).toBe("none");
    expect(hashLogId(undefined)).toBe("none");
    expect(hashLogId("")).toBe("none");
  });

  it("is keyed (HMAC), not a bare sha256 that can be brute-forced from short Twitch ids", () => {
    const bareSha = createHash("sha256").update("123456789").digest("hex").slice(0, 10);
    expect(hashLogId("123456789")).not.toBe(bareSha);
  });
});
