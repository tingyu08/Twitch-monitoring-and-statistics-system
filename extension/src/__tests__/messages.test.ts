import { describe, expect, it } from "vitest";

import { isBackgroundMessage, isContentMessage } from "../messages";

// 判別聯集守衛。SYNC_TOKEN 的 token 刻意不驗型別——格式錯誤
// 要由 background 回 success:false 讓前端重試，守衛擋掉會改成提示
// 重新整理（lastError 路徑）。
describe("isBackgroundMessage", () => {
  it("接受四種合法訊息", () => {
    expect(
      isBackgroundMessage({ type: "HEARTBEAT", channel: "demo", timestamp: "2026-01-01" })
    ).toBe(true);
    expect(isBackgroundMessage({ type: "SYNC_TOKEN", token: "a.b.c" })).toBe(true);
    expect(isBackgroundMessage({ type: "LOGOUT" })).toBe(true);
    expect(isBackgroundMessage({ type: "GET_STATUS" })).toBe(true);
  });

  it("SYNC_TOKEN token 格式錯誤仍放行（background 回 success:false）", () => {
    expect(isBackgroundMessage({ type: "SYNC_TOKEN", token: 123 })).toBe(true);
    expect(isBackgroundMessage({ type: "SYNC_TOKEN" })).toBe(true);
    expect(isBackgroundMessage({ type: "SYNC_TOKEN", token: { nested: true } })).toBe(true);
  });

  it("HEARTBEAT 缺欄位或型別錯誤不放行", () => {
    expect(isBackgroundMessage({ type: "HEARTBEAT", channel: "demo" })).toBe(false);
    expect(isBackgroundMessage({ type: "HEARTBEAT", channel: 1, timestamp: "x" })).toBe(false);
    expect(isBackgroundMessage({ type: "HEARTBEAT", channel: "demo", timestamp: 1 })).toBe(false);
  });

  it("未知 type 與非物件不放行", () => {
    expect(isBackgroundMessage({ type: "BMAD_CONTENT_PING" })).toBe(false);
    expect(isBackgroundMessage({ type: "NOPE" })).toBe(false);
    expect(isBackgroundMessage(null)).toBe(false);
    expect(isBackgroundMessage("HEARTBEAT")).toBe(false);
    expect(isBackgroundMessage(undefined)).toBe(false);
  });
});

describe("isContentMessage", () => {
  it("只接受 BMAD_CONTENT_PING", () => {
    expect(isContentMessage({ type: "BMAD_CONTENT_PING" })).toBe(true);
    expect(isContentMessage({ type: "HEARTBEAT" })).toBe(false);
    expect(isContentMessage(null)).toBe(false);
  });
});
