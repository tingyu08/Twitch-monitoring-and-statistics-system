import { isIrcReplyTimeoutError } from "../twitch-chat-channels";
import { TimeoutError } from "../../utils/timeout.utils";

describe("isIrcReplyTimeoutError", () => {
  it("逾時形狀為真：plain Error 與 twurple_timeout 字串碼", () => {
    expect(isIrcReplyTimeoutError(new Error("anything"))).toBe(true);
    expect(isIrcReplyTimeoutError("twurple_timeout")).toBe(true);
  });

  it("非逾時形狀為假：被封字串碼、具名錯誤、自家 TimeoutError", () => {
    expect(isIrcReplyTimeoutError("msg_banned")).toBe(false);
    expect(isIrcReplyTimeoutError("msg_channel_suspended")).toBe(false);
    expect(isIrcReplyTimeoutError(new TypeError("limiter gone"))).toBe(false);
    const destroyed = new Error("destroyed");
    destroyed.name = "RateLimiterDestroyedError";
    expect(isIrcReplyTimeoutError(destroyed)).toBe(false);
    // 排隊等太久的自家逾時不重試（重用 pending promise 無意義）
    expect(isIrcReplyTimeoutError(new TimeoutError("join abc timed out", 15_000))).toBe(false);
    expect(isIrcReplyTimeoutError(undefined)).toBe(false);
    expect(isIrcReplyTimeoutError(null)).toBe(false);
  });
});
