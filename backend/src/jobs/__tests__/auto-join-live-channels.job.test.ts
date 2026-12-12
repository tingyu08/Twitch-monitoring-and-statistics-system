jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn().mockReturnValue({ stop: jest.fn() }) },
  schedule: jest.fn().mockReturnValue({ stop: jest.fn() }),
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    channel: { findMany: jest.fn() },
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

function listenerInfo(channelName: string) {
  return { channelName, isLive: true, lastActivity: new Date(), priority: 10, viewerCount: 0 };
}

describe("AutoJoinLiveChannelsJob reconciliation (review-r6-EC)", () => {
  beforeEach(() => {
    jest.resetAllMocks();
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
    expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 600);
    setTimeoutSpy.mockRestore();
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
