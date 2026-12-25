jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn().mockReturnValue({ stop: jest.fn() }) },
  schedule: jest.fn().mockReturnValue({ stop: jest.fn() }),
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    channel: { findMany: jest.fn(), findFirst: jest.fn() },
  },
}));

jest.mock("../../services/chat-listener-manager", () => ({
  chatListenerManager: {
    getChannels: jest.fn(),
    requestListen: jest.fn(),
    stopListening: jest.fn(),
  },
}));

jest.mock("../../services/twitch-chat.service", () => ({
  twurpleChatService: { getStatus: jest.fn() },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { AutoJoinLiveChannelsJob } from "../auto-join-live-channels.job";
import { prisma } from "../../db/prisma";
import { chatListenerManager } from "../../services/chat-listener-manager";
import { twurpleChatService } from "../../services/twitch-chat.service";
import { logger } from "../../utils/logger";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

function listenerInfo(channelName: string) {
  return { channelName, isLive: true, lastActivity: new Date(), priority: 10, viewerCount: 0 };
}

describe("AutoJoinLiveChannelsJob reconciliation (review-r6-EC)", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    resetJobStatusForTests();
    (chatListenerManager.requestListen as jest.Mock).mockResolvedValue(true);
    (chatListenerManager.stopListening as jest.Mock).mockResolvedValue(undefined);
    (twurpleChatService.getStatus as jest.Mock).mockReturnValue({ channels: ["livea"] });
  });

  it("stops listeners for channels that are no longer monitored", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { channelName: "LiveA", isLive: true },
    ]);
    (chatListenerManager.getChannels as jest.Mock).mockReturnValue([
      listenerInfo("livea"),
      listenerInfo("orphan"),
    ]);

    await new AutoJoinLiveChannelsJob().execute();

    expect(chatListenerManager.stopListening).toHaveBeenCalledTimes(1);
    expect(chatListenerManager.stopListening).toHaveBeenCalledWith("orphan");
    expect(chatListenerManager.requestListen).toHaveBeenCalledWith("LiveA", {
      isLive: true,
      priority: 10,
    });
  });

  it("releases listeners even when no channel is monitored anymore", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    (chatListenerManager.getChannels as jest.Mock).mockReturnValue([listenerInfo("orphan")]);

    await new AutoJoinLiveChannelsJob().execute();

    expect(chatListenerManager.stopListening).toHaveBeenCalledWith("orphan");
    expect(jobEntry("auto-join-live-channels")?.lastOutcome).toBe("success");
  });

  it("空清單且停止孤兒失敗不可記 success（WV ERR-2）", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    (chatListenerManager.getChannels as jest.Mock).mockReturnValue([listenerInfo("orphan")]);
    (chatListenerManager.stopListening as jest.Mock).mockRejectedValueOnce(
      new Error("leave failed")
    );

    await new AutoJoinLiveChannelsJob().execute();

    expect(jobEntry("auto-join-live-channels")?.lastOutcome).toBe("failure");
    expect(jobEntry("auto-join-live-channels")?.lastFailed).toBe(1);
  });

  it("keeps going when stopping one orphan fails", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { channelName: "livea", isLive: true },
    ]);
    (chatListenerManager.getChannels as jest.Mock).mockReturnValue([
      listenerInfo("bad"),
      listenerInfo("good"),
    ]);
    (chatListenerManager.stopListening as jest.Mock)
      .mockRejectedValueOnce(new Error("leave failed"))
      .mockResolvedValue(undefined);

    await new AutoJoinLiveChannelsJob().execute();

    expect(chatListenerManager.stopListening).toHaveBeenCalledWith("good");
    expect(chatListenerManager.requestListen).toHaveBeenCalledWith("livea", {
      isLive: true,
      priority: 10,
    });
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("AutoJoinLiveChannelsJob join pacing (review-r6-EG)", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    resetJobStatusForTests();
    jest.useFakeTimers();
    (chatListenerManager.stopListening as jest.Mock).mockResolvedValue(undefined);
    (chatListenerManager.getChannels as jest.Mock).mockReturnValue([]);
    (twurpleChatService.getStatus as jest.Mock).mockReturnValue({ channels: [] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("does not wait 600ms when requestListen returns false (capacity full)", async () => {
    // 第 6 輪審查 EG：名額已滿沒送 JOIN，不應每頻道空等 600ms
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { channelName: "full1", isLive: true },
      { channelName: "full2", isLive: true },
    ]);
    (chatListenerManager.requestListen as jest.Mock).mockResolvedValue(false);
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");

    await new AutoJoinLiveChannelsJob().execute();

    expect(chatListenerManager.requestListen).toHaveBeenCalledTimes(2);
    // WV：requestListen 回 false 算 skipped，整輪 partial
    expect(jobEntry("auto-join-live-channels")?.lastOutcome).toBe("partial");
    expect(jobEntry("auto-join-live-channels")?.lastSkipped).toBe(2);
    expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 600);
    setTimeoutSpy.mockRestore();
  });

  // YY：重查唯讀查詢卡住時 10 秒逾時中止整輪，不逐台繼續查
  // （被放棄的查詢各占一條連線會吃光池子），記 failure。
  it("aborts the round when the channel recheck query hangs", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { channelName: "offa", isLive: false },
      { channelName: "offb", isLive: false },
    ]);
    (twurpleChatService.getStatus as jest.Mock).mockReturnValue({ channels: ["offa", "offb"] });
    (chatListenerManager.getChannels as jest.Mock).mockReturnValue([
      listenerInfo("offa"),
      listenerInfo("offb"),
    ]);
    (prisma.channel.findFirst as jest.Mock).mockReturnValue(new Promise(() => {}));

    const run = new AutoJoinLiveChannelsJob().execute();
    await jest.advanceTimersByTimeAsync(10_000);
    await run;

    expect(prisma.channel.findFirst).toHaveBeenCalledTimes(1);
    expect(jobEntry("auto-join-live-channels")?.lastOutcome).toBe("failure");
  });

  it("still waits 600ms after a successful new JOIN", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { channelName: "newone", isLive: true },
    ]);
    (chatListenerManager.requestListen as jest.Mock).mockResolvedValue(true);
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");

    const run = new AutoJoinLiveChannelsJob().execute();
    await jest.advanceTimersByTimeAsync(600);
    await run;

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 600);
    setTimeoutSpy.mockRestore();
  });
});
