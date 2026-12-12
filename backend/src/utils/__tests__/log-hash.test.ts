import { createHash } from "crypto";

import { hashLogId, redactCacheKeyForLog } from "../log-hash";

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

// 第 6 輪審查 DW G1：cache key/tag 進 log 只留前綴類別，id 片段 hash
describe("redactCacheKeyForLog", () => {
  it("keeps only the category prefix and hashes viewer/channel id segments", () => {
    const redacted = redactCacheKeyForLog("viewer:v-123456:channel:c-987654:stats:7d");
    expect(redacted).toMatch(/^viewer:#[0-9a-f]{10}$/);
    expect(redacted).not.toContain("v-123456");
    expect(redacted).not.toContain("c-987654");
    expect(redactCacheKeyForLog("viewer:v-123456:channel:c-987654:stats:7d")).toBe(redacted);
  });

  it("redacts tags, auth lookup keys and multi-id keys", () => {
    expect(redactCacheKeyForLog("viewer:v-1")).toMatch(/^viewer:#[0-9a-f]{10}$/);
    expect(redactCacheKeyForLog("viewer-auth:twitch:555")).toMatch(/^viewer-auth:#[0-9a-f]{10}$/);
    const detail = redactCacheKeyForLog("channel-detail-all:v-1:c-2:7d");
    expect(detail).toMatch(/^channel-detail-all:#[0-9a-f]{10}$/);
    expect(detail).not.toContain("v-1");
  });

  it("strips internal Redis prefixes and glob wildcards from patterns", () => {
    expect(redactCacheKeyForLog("bmad:cache:viewer:v-1:*")).toBe(
      redactCacheKeyForLog("viewer:v-1:")
    );
    expect(redactCacheKeyForLog("bmad:cache:*")).toBe("none");
    expect(redactCacheKeyForLog("revenue:")).toBe("revenue");
  });

  it("hashes whole value when there is no recognisable category", () => {
    expect(redactCacheKeyForLog("123456789")).toMatch(/^key:#[0-9a-f]{10}$/);
    expect(redactCacheKeyForLog(":channels_list")).toMatch(/^key:#[0-9a-f]{10}$/);
    expect(redactCacheKeyForLog("\nFAKE LOG:x")).toMatch(/^key:#[0-9a-f]{10}$/);
    expect(redactCacheKeyForLog(undefined)).toBe("none");
  });
});
