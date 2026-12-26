/**
 * ADS（rescore-2 #79）：socket 事件 runtime 守衛。鎖定漂移修正：
 * startedAt null 合法、型別錯誤降 null 不丟事件；stats delta
 * undefined/NaN 擋下（曾把 NaN 寫進頻道快取）。
 */
import {
  parseChannelUpdatePayload,
  parseChatHeatPayload,
  parseStatsUpdateBatchPayload,
  parseStatsUpdatePayload,
  parseStreamOfflinePayload,
  parseStreamOnlinePayload,
  parseStreamRaidPayload,
} from "../socket-event-guards";

describe("socket-event-guards (ADS)", () => {
  it("stream.online startedAt null 合法、字串保留、數字降 null 不丟事件", () => {
    const base = { channelId: "c1", channelName: "demo" };
    expect(parseStreamOnlinePayload({ ...base, startedAt: null })?.startedAt).toBeNull();
    expect(
      parseStreamOnlinePayload({ ...base, startedAt: "2026-12-26T00:00:00.000Z" })?.startedAt
    ).toBe("2026-12-26T00:00:00.000Z");
    expect(parseStreamOnlinePayload({ ...base, startedAt: 123 })?.startedAt).toBeNull();
    expect(parseStreamOnlinePayload({ ...base })?.startedAt).toBeNull();
  });

  it("stream.online/offline 識別欄位至少一者、形狀全錯擋下", () => {
    expect(parseStreamOnlinePayload({ channelId: "c1", startedAt: null })).not.toBeNull();
    expect(parseStreamOnlinePayload({ channelName: "demo", startedAt: null })).not.toBeNull();
    expect(parseStreamOnlinePayload({ startedAt: null })).toBeNull();
    expect(parseStreamOnlinePayload(null)).toBeNull();
    expect(parseStreamOnlinePayload("stream.online")).toBeNull();
    expect(parseStreamOfflinePayload({ channelName: "demo" })).not.toBeNull();
    expect(parseStreamOfflinePayload({})).toBeNull();
  });

  it("stream.online 數值/布林欄位型別錯誤降 undefined", () => {
    const parsed = parseStreamOnlinePayload({
      channelId: "c1",
      channelName: "demo",
      startedAt: null,
      viewerCount: "many",
      notify: "yes",
      title: 42,
    });
    expect(parsed?.viewerCount).toBeUndefined();
    expect(parsed?.notify).toBeUndefined();
    expect(parsed?.title).toBeUndefined();
  });

  it("channel.update 需要任一識別欄位", () => {
    expect(parseChannelUpdatePayload({ twitchChannelId: "tw1", title: "t" })).not.toBeNull();
    expect(parseChannelUpdatePayload({ title: "t" })).toBeNull();
    expect(parseChannelUpdatePayload({ channelId: "c1", startedAt: 123 })?.startedAt).toBeNull();
  });

  it("stats-update delta 必須有限數字", () => {
    expect(parseStatsUpdatePayload({ channelId: "c1", messageCountDelta: 3 })).toEqual({
      channelId: "c1",
      messageCountDelta: 3,
    });
    expect(parseStatsUpdatePayload({ channelId: "c1" })).toBeNull();
    expect(parseStatsUpdatePayload({ channelId: "c1", messageCountDelta: Number.NaN })).toBeNull();
    expect(
      parseStatsUpdatePayload({ channelId: "c1", messageCountDelta: Number.POSITIVE_INFINITY })
    ).toBeNull();
    expect(parseStatsUpdatePayload({ messageCountDelta: 3 })).toBeNull();
  });

  it("stats-update-batch 逐筆過濾壞筆、非陣列擋下", () => {
    expect(
      parseStatsUpdateBatchPayload({
        updates: [
          { channelId: "c1", messageCountDelta: 1 },
          { channelId: "c2" },
          { channelId: "c3", messageCountDelta: 2 },
        ],
      })
    ).toEqual({
      updates: [
        { channelId: "c1", messageCountDelta: 1 },
        { channelId: "c3", messageCountDelta: 2 },
      ],
    });
    expect(parseStatsUpdateBatchPayload({ updates: "nope" })).toBeNull();
    expect(parseStatsUpdateBatchPayload(null)).toBeNull();
  });

  it("chat.heat/stream.raid 必填欄位型別錯誤擋下", () => {
    expect(parseChatHeatPayload({ channelName: "demo", heatLevel: 5 })).not.toBeNull();
    expect(parseChatHeatPayload({ channelName: "demo", heatLevel: "5" })).toBeNull();
    expect(parseChatHeatPayload({ heatLevel: 5 })).toBeNull();
    expect(
      parseStreamRaidPayload({ channelName: "demo", raider: "r", viewers: 10 })
    ).not.toBeNull();
    expect(parseStreamRaidPayload({ channelName: "demo", raider: "r" })).toBeNull();
    expect(parseStreamRaidPayload({ channelName: "demo", viewers: 10 })).toBeNull();
  });
});
