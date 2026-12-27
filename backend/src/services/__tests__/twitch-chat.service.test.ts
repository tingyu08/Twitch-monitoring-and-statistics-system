jest.mock("../../utils/logger", () => ({
  twurpleLoggerOptions: () => ({ minLevel: "error" }),
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    channel: {
      findFirst: jest.fn(),
    },
    twitchToken: {
      findFirst: jest.fn(),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));

jest.mock("../websocket.gateway", () => ({
  webSocketGateway: {
    broadcastChatHeat: jest.fn(),
    broadcastRaid: jest.fn(),
  },
}));

jest.mock("../../services/viewer-message.repository", () => ({
  viewerMessageRepository: {
    saveMessage: jest.fn(),
  },
}));

jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn(),
  encryptToken: jest.fn(),
}));

// 驗證失敗先 refresh 的分支需可控 mock，否則 findUnique 恆 null 只測到舊路徑
jest.mock("../token-refresh", () => ({
  refreshAndPersistToken: jest.fn(),
  // 照真邏輯以型別判斷
  isRefreshTokenInvalidError: (error: unknown) =>
    error instanceof jest.requireActual("../../utils/errors").RefreshTokenInvalidError,
}));

jest.mock("../../utils/esm-import", () => ({
  importTwurpleAuth: jest.fn(),
  importTwurpleChat: jest.fn(),
}));

// rejoin 分散式取鎖路徑鎖定測試需可控協調器（非分散式路徑不呼叫）
jest.mock("../distributed-coordinator", () => ({
  distributedCoordinator: {
    isHeld: jest.fn().mockReturnValue(false),
    tryAcquireChannel: jest.fn().mockResolvedValue(true),
    releaseChannel: jest.fn().mockResolvedValue(undefined),
  },
}));

import { prisma } from "../../db/prisma";
import { fake, spyOnPrivate } from "../../../test-helpers/private-access";
import { viewerMessageRepository } from "../../services/viewer-message.repository";
import { decryptToken, encryptToken } from "../../utils/crypto.utils";
import { importTwurpleAuth, importTwurpleChat } from "../../utils/esm-import";
import { logger } from "../../utils/logger";
import { webSocketGateway } from "../websocket.gateway";
import { TwurpleChatService } from "../twitch-chat.service";
import { ChatHeatTracker } from "../twitch-chat-heat";
import type { ChatEventHandlers } from "../twitch-chat-events";
import type { ChatConnectionManager } from "../twitch-chat-connection";
import { distributedCoordinator } from "../distributed-coordinator";
import { refreshAndPersistToken } from "../token-refresh";
import { RefreshTokenInvalidError } from "../../utils/errors";
import { TimeoutError } from "../../utils/timeout.utils";

// 真型別 fake 工廠。ChatMessage/ChatUser 是 class，
// 測試只讀 id/date/userInfo/bits/emoteOffsets/channelId/tags，
// 缺欄位在此一處補齊，cast 封裝在工廠內，呼叫端參數型別完整。
import type {
  ChatClientInterface,
  TwitchChatMessage,
  TwitchGiftSubInfo,
  TwitchRaidInfo,
  TwitchSubInfo,
  TwitchUserNotice,
} from "../../types/twurple-chat.types";

function fakeChatMessage(overrides: {
  userId?: string;
  displayName?: string;
  badges?: Map<string, string>;
  bits?: number;
  date?: Date;
  emoteOffsets?: Map<string, string[]>;
  channelId?: string | null;
  tags?: Map<string, string>;
}): TwitchChatMessage {
  return {
    id: "msg-1",
    userInfo: {
      userId: overrides.userId ?? "viewer-1",
      displayName: overrides.displayName ?? "Alice",
      badges: overrides.badges ?? new Map<string, string>(),
    },
    bits: overrides.bits ?? 0,
    date: overrides.date ?? new Date("2026-02-26T10:00:00.000Z"),
    emoteOffsets: overrides.emoteOffsets ?? new Map<string, string[]>(),
    channelId: overrides.channelId === undefined ? "room-1" : overrides.channelId,
    tags: overrides.tags ?? new Map<string, string>(),
  } as unknown as TwitchChatMessage;
}

function fakeSubInfo(overrides: Partial<TwitchSubInfo>): TwitchSubInfo {
  return {
    userId: "user-1",
    displayName: "User One",
    plan: "1000",
    planName: "Tier 1",
    isPrime: false,
    months: 1,
    ...overrides,
  };
}

function fakeUserNotice(userId: string): TwitchUserNotice {
  return {
    id: "notice-1",
    date: new Date("2026-02-26T10:00:00.000Z"),
    userInfo: { userId },
  } as unknown as TwitchUserNotice;
}

function fakeGiftSubInfo(overrides: Partial<TwitchGiftSubInfo>): TwitchGiftSubInfo {
  return { ...fakeSubInfo({}), giftDuration: 1, ...overrides };
}

/** 補齊 ChatClientInterface 全部入口的 fake（缺方法編譯期就紅）。 */
function makeFakeChatClient(
  overrides: { [K in keyof ChatClientInterface]?: unknown } = {}
): ChatClientInterface {
  return {
    connect: jest.fn(),
    join: jest.fn().mockResolvedValue(undefined),
    part: jest.fn(),
    quit: jest.fn(),
    onAction: jest.fn(),
    onMessage: jest.fn(),
    onSub: jest.fn(),
    onResub: jest.fn(),
    onSubGift: jest.fn(),
    onRaid: jest.fn(),
    onDisconnect: jest.fn(),
    onConnect: jest.fn(),
    onAuthenticationSuccess: jest.fn(),
    onAuthenticationFailure: jest.fn(),
    onTokenFetchFailure: jest.fn(),
    ...overrides,
  } as ChatClientInterface;
}

// 未設 TWITCH_CHAT_BOT_STREAMER_ID 時聊天監聽停用，既有測試預設指定 bot 擁有者。
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
beforeEach(() => {
  process.env.TWITCH_CHAT_BOT_STREAMER_ID = "streamer-1";
  delete process.env.TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN;
});
afterEach(() => {
  delete process.env.TWITCH_CHAT_BOT_STREAMER_ID;
  delete process.env.TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN;
  process.env.NODE_ENV = ORIGINAL_NODE_ENV;
});

describe("TwurpleChatService heat detection", () => {
  let nowMs = 1_000_000;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, "now").mockImplementation(() => nowMs);
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "channel-1" });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
  });

  it("triggers chat heat alert and respects cooldown", async () => {
    const service = new TwurpleChatService();

    for (let i = 0; i < 50; i += 1) {
      await service["heat"].checkChatHeat("demo", "hello world");
    }

    expect(webSocketGateway.broadcastChatHeat).toHaveBeenCalledTimes(1);
    // payload 僅含 channelId/channelName/heatLevel，不夾帶聊天內容
    expect(webSocketGateway.broadcastChatHeat).toHaveBeenCalledWith({
      channelId: "channel-1",
      channelName: "demo",
      heatLevel: 50,
    });

    nowMs += 1000;
    await service["heat"].checkChatHeat("demo", "still hot");
    expect(webSocketGateway.broadcastChatHeat).toHaveBeenCalledTimes(1);

    nowMs += 31_000;
    for (let i = 0; i < 50; i += 1) {
      await service["heat"].checkChatHeat("demo", "hot again");
    }

    expect(webSocketGateway.broadcastChatHeat).toHaveBeenCalledTimes(2);
    await service.disconnect();
  });

  it("compacts stale timestamps when sliding window index grows", async () => {
    const service = new TwurpleChatService();
    const channelName = "compact-channel";
    const stale = Array.from({ length: 200 }, (_, i) => nowMs - 10_000 + i);

    service["heat"].messageTimestamps.set(channelName, stale);
    service["heat"].heatWindowStartIndex.set(channelName, 150);

    await service["heat"].checkChatHeat(channelName, "one fresh message");

    const timestamps = service["heat"].messageTimestamps.get(channelName) as number[];
    const startIndex = service["heat"].heatWindowStartIndex.get(channelName);

    expect(timestamps).toHaveLength(1);
    expect(startIndex).toBe(0);
    expect(webSocketGateway.broadcastChatHeat).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it("skips heat alert when channel id lookup fails", async () => {
    const service = new TwurpleChatService();
    (prisma.channel.findFirst as jest.Mock).mockResolvedValueOnce(null);

    for (let i = 0; i < 50; i += 1) {
      await service["heat"].checkChatHeat("missing-channel", "burst");
    }

    expect(webSocketGateway.broadcastChatHeat).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it("cleanup removes stale channel heat data and cache entries", async () => {
    const service = new TwurpleChatService();
    const staleTs = [nowMs - 60_000, nowMs - 59_000];

    service["heat"].messageTimestamps.set("stale", staleTs);
    service["heat"].heatWindowStartIndex.set("stale", 1);
    service["heat"].lastHeatAlert.set("stale", nowMs - 60_000);
    service["heat"].channelIdCache.set("stale", "channel-stale");

    service["heat"].cleanupStaleHeatData();

    expect(service["heat"].messageTimestamps.has("stale")).toBe(false);
    expect(service["heat"].heatWindowStartIndex.has("stale")).toBe(false);
    expect(service["heat"].lastHeatAlert.has("stale")).toBe(false);
    expect(service["heat"].channelIdCache.has("stale")).toBe(false);

    await service.disconnect();
  });

  it("reuses cached channel id without querying DB", async () => {
    const service = new TwurpleChatService();

    service["heat"].channelIdCache.set("demo", "cached-1");
    const channelId = await service["heat"].getChannelId("Demo");

    expect(channelId).toBe("cached-1");
    expect(prisma.channel.findFirst).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it("evicts oldest channel cache entry when max size reached", async () => {
    const service = new TwurpleChatService();

    for (let i = 0; i < 500; i += 1) {
      service["heat"].channelIdCache.set(`old-${i}`, `id-${i}`);
    }
    (prisma.channel.findFirst as jest.Mock).mockResolvedValueOnce({ id: "new-id" });

    const channelId = await service["heat"].getChannelId("Newest");

    expect(channelId).toBe("new-id");
    expect(service["heat"].channelIdCache.has("old-0")).toBe(false);
    expect(service["heat"].channelIdCache.get("newest")).toBe("new-id");
    expect(service["heat"].channelIdCache.size).toBe(500);
    await service.disconnect();
  });

  // 查無頻道寫負快取，60 秒內不重打 DB
  it("negative-caches missing channel lookup for 60s (KV)", async () => {
    const service = new TwurpleChatService();
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue(null);

    expect(await service["heat"].getChannelId("missing")).toBeNull();
    expect(await service["heat"].getChannelId("missing")).toBeNull();
    expect(prisma.channel.findFirst).toHaveBeenCalledTimes(1);

    nowMs += 61_000;
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "found-1" });
    expect(await service["heat"].getChannelId("missing")).toBe("found-1");
    expect(prisma.channel.findFirst).toHaveBeenCalledTimes(2);
    await service.disconnect();
  });

  // 同頻道同時查詢合併成一次 DB 查詢
  it("coalesces concurrent channel id lookups (KV)", async () => {
    const service = new TwurpleChatService();
    let resolveQuery: (value: { id: string }) => void = () => {};
    (prisma.channel.findFirst as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        })
    );

    const first = service["heat"].getChannelId("demo");
    const second = service["heat"].getChannelId("demo");
    resolveQuery({ id: "channel-9" });

    expect(await first).toBe("channel-9");
    expect(await second).toBe("channel-9");
    expect(prisma.channel.findFirst).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it("cleanup removes orphaned lastHeatAlert entries", async () => {
    const service = new TwurpleChatService();

    service["heat"].lastHeatAlert.set("orphan", nowMs - 1000);
    service["heat"].cleanupStaleHeatData();

    expect(service["heat"].lastHeatAlert.has("orphan")).toBe(false);
    await service.disconnect();
  });

  it("parses normal message and triggers async heat check", async () => {
    const service = new TwurpleChatService();
    const heatSpy = spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    service["events"].handleMessage(
      "#Demo",
      "alice",
      "hello",
      fakeChatMessage({
        badges: new Map<string, string>([["subscriber", "1"]]),
        emoteOffsets: new Map<string, string[]>([["25", []]]),
      })
    );

    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledWith(
      "Demo",
      expect.objectContaining({
        viewerId: "viewer-1",
        username: "alice",
        displayName: "Alice",
        messageText: "hello",
        messageType: "CHAT",
      })
    );
    expect(heatSpy).toHaveBeenCalledWith("Demo", "hello");

    await service.disconnect();
  });

  // 共享聊天：官方範例原始房 room-id=12826、轉送到
  // room-id=197886470 時 source-room-id 仍為 12826。
  it("does not save shared-chat forwarded cheer but still checks heat", async () => {
    const service = new TwurpleChatService();
    const heatSpy = spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    service["events"].handleMessage(
      "#twitchrivals",
      "alice",
      "cheer100",
      fakeChatMessage({
        bits: 100,
        channelId: "197886470",
        tags: new Map<string, string>([["source-room-id", "12826"]]),
      })
    );

    expect(viewerMessageRepository.saveMessage).not.toHaveBeenCalled();
    expect(heatSpy).toHaveBeenCalledTimes(1);
    expect(heatSpy).toHaveBeenCalledWith("twitchrivals", "cheer100");

    await service.disconnect();
  });

  it("saves shared-chat message sent in the original room", async () => {
    const service = new TwurpleChatService();
    spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    service["events"].handleMessage(
      "#twitch",
      "alice",
      "hello",
      fakeChatMessage({
        channelId: "12826",
        tags: new Map<string, string>([["source-room-id", "12826"]]),
      })
    );

    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledTimes(1);
    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledWith(
      "twitch",
      expect.objectContaining({ messageText: "hello", messageType: "CHAT" })
    );

    await service.disconnect();
  });

  it("saves message with empty source-room-id tag", async () => {
    const service = new TwurpleChatService();
    spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    service["events"].handleMessage(
      "#demo",
      "alice",
      "hello",
      fakeChatMessage({
        channelId: "12826",
        tags: new Map<string, string>([["source-room-id", ""]]),
      })
    );

    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledTimes(1);

    await service.disconnect();
  });

  it("does not save shared-chat forwarded action message via onAction wiring", async () => {
    const service = new TwurpleChatService();
    let onAction:
      ((channel: string, user: string, text: string, msg: TwitchChatMessage) => void) | undefined;
    const fakeChatClient = makeFakeChatClient({
      onAction: jest.fn(
        (cb: (channel: string, user: string, text: string, msg: TwitchChatMessage) => void) => {
          onAction = cb;
        }
      ),
    });
    spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    service["state"].chatClient = fake(fakeChatClient);
    service["events"].setupEventHandlers();
    onAction?.(
      "#twitchrivals",
      "alice",
      "waves",
      fakeChatMessage({
        channelId: "197886470",
        tags: new Map<string, string>([["source-room-id", "12826"]]),
      })
    );

    expect(viewerMessageRepository.saveMessage).not.toHaveBeenCalled();

    await service.disconnect();
  });

  it("handles message parsing/storage errors safely", async () => {
    const service = new TwurpleChatService();
    (viewerMessageRepository.saveMessage as jest.Mock).mockImplementationOnce(() => {
      throw new Error("save failed");
    });

    service["events"].handleMessage("#Demo", "alice", "hello", fakeChatMessage({ bits: 10 }));

    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "處理聊天室訊息失敗",
      expect.any(Error)
    );

    await service.disconnect();
  });

  it("saves subscription and gift-sub events then performs heat check", async () => {
    const service = new TwurpleChatService();
    const heatSpy = spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    service["events"].handleSubscription(
      "#demo",
      "user1",
      fakeSubInfo({ message: "thanks" }),
      null
    );
    service["events"].handleGiftSub(
      "#demo",
      "gifter",
      fakeGiftSubInfo({ displayName: "target", gifterDisplayName: "gifterName" }),
      null
    );

    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledWith(
      "demo",
      expect.objectContaining({
        viewerId: "user1",
        messageType: "SUBSCRIPTION",
        messageText: "thanks",
      })
    );
    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledWith(
      "demo",
      expect.objectContaining({
        viewerId: "gifter",
        messageType: "GIFT_SUBSCRIPTION",
        // 不含受贈者名稱
        messageText: "Gifted sub",
      })
    );
    expect(heatSpy).toHaveBeenCalledWith("demo", "New Subscription!");
    expect(heatSpy).toHaveBeenCalledWith("demo", "Gift Sub!");

    await service.disconnect();
  });

  it("broadcasts raid with resolved channel id and still checks heat", async () => {
    const service = new TwurpleChatService();
    const channelSpy = spyOnPrivate<ChatHeatTracker["getChannelId"]>(
      service["heat"],
      "getChannelId"
    ).mockResolvedValue("channel-raid");
    const heatSpy = spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    await service["events"].handleRaid(
      "#demo",
      "raider",
      { viewerCount: 42, displayName: "RaidUser" },
      null
    );

    expect(channelSpy).toHaveBeenCalledWith("demo");
    expect(webSocketGateway.broadcastRaid).toHaveBeenCalledWith({
      channelId: "channel-raid",
      channelName: "demo",
      raider: "RaidUser",
      viewers: 42,
    });
    expect(heatSpy).toHaveBeenCalledWith("demo", "Raid from raider");

    await service.disconnect();
  });

  it("does not broadcast raid when channel id is missing", async () => {
    const service = new TwurpleChatService();
    spyOnPrivate<ChatHeatTracker["getChannelId"]>(
      service["heat"],
      "getChannelId"
    ).mockResolvedValue(null);
    const heatSpy = spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    await service["events"].handleRaid(
      "#demo",
      "raider",
      { viewerCount: 99, displayName: "RaidUser" },
      null
    );

    expect(webSocketGateway.broadcastRaid).not.toHaveBeenCalled();
    expect(heatSpy).toHaveBeenCalledWith("demo", "Raid from raider");

    await service.disconnect();
  });
});

describe("TwurpleChatService initialize/join/leave lifecycle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "csec";
    (importTwurpleChat as jest.Mock).mockResolvedValue({
      ChatClient: jest.fn().mockImplementation(() => ({
        onMessage: jest.fn(),
        onAction: jest.fn(),
        onAuthenticationFailure: jest.fn(),
        onTokenFetchFailure: jest.fn(),
        onSub: jest.fn(),
        onResub: jest.fn(),
        onSubGift: jest.fn(),
        onRaid: jest.fn(),
        onDisconnect: jest.fn(),
        onConnect: jest.fn(),
        onAuthenticationSuccess: jest.fn(),
        connect: jest.fn().mockResolvedValue(undefined),
        join: jest.fn().mockResolvedValue(undefined),
        part: jest.fn().mockResolvedValue(undefined),
        quit: jest.fn(),
      })),
    });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => ({
        onRefresh: jest.fn(),
        onRefreshFailure: jest.fn(),
        addUserForToken: jest.fn().mockResolvedValue(undefined),
      })),
    });
    (decryptToken as jest.Mock).mockImplementation((v: string) => `dec:${v}`);
    (encryptToken as jest.Mock).mockImplementation((v: string) => `enc:${v}`);
    (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({
      id: "token-1",
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt: new Date(Date.now() + 3600_000),
      updatedAt: new Date(Date.now() - 1000),
      streamer: {
        displayName: "Owner",
        channels: [{ channelName: "owner_channel" }],
      },
    });
    (prisma.twitchToken.update as jest.Mock).mockResolvedValue(undefined);
    (prisma.twitchToken.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    // 世代守衛讀列預設仍是 token-1 的 r1（各測試可覆寫）
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "r1",
    });
  });

  it("warns and exits when no token record exists", async () => {
    const service = new TwurpleChatService();
    (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValueOnce(null);

    await service.initialize();

    expect(logger.warn).toHaveBeenCalledWith(
      "Twurple Chat",
      "資料庫中找不到可用的使用者 Token，請先登入 Twitch。聊天室監聽已停用。"
    );
    expect(service["state"].chatClient).toBeNull();
    await service.disconnect();
  });

  // pickActiveStreamerToken 永不返回時 30 秒逾時走既有 catch
  // （記 log、排背景重試），initializing 清除，不永久卡住。
  it("token 查詢永不返回時 initialize 逾時排重試（YZ）", async () => {
    jest.useFakeTimers();
    try {
      const service = new TwurpleChatService();
      (prisma.twitchToken.findFirst as jest.Mock).mockImplementationOnce(
        () => new Promise(() => undefined)
      );

      const initializing = service.initialize();
      await jest.advanceTimersByTimeAsync(30_000);
      await initializing;

      expect(logger.error).toHaveBeenCalledWith(
        "Twurple Chat",
        "查詢聊天 bot token 失敗",
        expect.anything()
      );
      expect(service["connection"].initializing).toBe(false);
      expect(service["connection"].retryTimer).not.toBeNull();
      await service.disconnect();
    } finally {
      jest.useRealTimers();
    }
  });

  it("warns and exits when twitch credentials are missing", async () => {
    const service = new TwurpleChatService();
    process.env.TWITCH_CLIENT_ID = "";
    process.env.TWITCH_CLIENT_SECRET = "";

    await service.initialize();

    expect(logger.warn).toHaveBeenCalledWith(
      "Twurple Chat",
      "缺少 TWITCH_CLIENT_ID 或 TWITCH_CLIENT_SECRET，聊天室監聽已停用。"
    );
    await service.disconnect();
  });

  it("initializes chat client, registers handlers, and auto-joins owner channel", async () => {
    const service = new TwurpleChatService();
    let onAuthSuccess: (() => void) | undefined;
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onAuthenticationFailure: jest.fn(),
      onTokenFetchFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn(),
      onConnect: jest.fn(),
      onAuthenticationSuccess: jest.fn((cb: () => void) => {
        onAuthSuccess = cb;
      }),
      connect: jest.fn().mockResolvedValue(undefined),
      join: jest.fn().mockResolvedValue(undefined),
      part: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn(),
    };
    const provider = {
      onRefresh: jest.fn(),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };

    (importTwurpleChat as jest.Mock).mockResolvedValue({
      ChatClient: jest.fn().mockImplementation(() => fakeChatClient),
    });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });

    await service.initialize();

    expect(fakeChatClient.connect).toHaveBeenCalledTimes(1);
    expect(provider.addUserForToken).toHaveBeenCalledTimes(1);
    // connect() 同步返回不代表已連線，驗證成功前不可宣稱
    // connected、不可提早 join own channel
    expect(service.getStatus().connected).toBe(false);
    expect(fakeChatClient.join).not.toHaveBeenCalled();

    onAuthSuccess?.();
    await new Promise((resolve) => setImmediate(resolve));

    expect(fakeChatClient.join).toHaveBeenCalledWith("owner_channel");
    expect(service.getStatus().connected).toBe(true);
    expect(service.getStatus().channels).toContain("owner_channel");
    expect(decryptToken).toHaveBeenCalledWith("a1");
    expect(decryptToken).toHaveBeenCalledWith("r1");

    await service.disconnect();
    expect(fakeChatClient.quit).toHaveBeenCalledTimes(1);
  });

  // 換 client 前失敗（addUserForToken）不可把舊連線標假紅、
  // 不可先換 currentTokenId，否則重試被已連線守衛擋下永不重建
  it("addUserForToken failure keeps old client connected and currentTokenId (ZN)", async () => {
    const service = new TwurpleChatService();
    const oldClient = makeFakeChatClient();
    service["state"].chatClient = fake(oldClient);
    service["state"].isConnected = true;
    service["state"].currentTokenId = "old-token";
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue(null);
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => ({
        onRefresh: jest.fn(),
        onRefreshFailure: jest.fn(),
        addUserForToken: jest.fn().mockRejectedValue(new Error("boom")),
      })),
    });

    await service.initialize();

    expect(service.getStatus().connected).toBe(true);
    expect(service["state"].currentTokenId).toBe("old-token");
    expect(service["state"].chatClient).toBe(oldClient);
    expect(service["connection"].retryTimer).not.toBeNull();
    await service.disconnect();
  });

  // ensureOwn join 期間鎖被放掉，join 後複查重新取不到就離開
  it("ensureOwnChannelJoined leaves when lock lost during join (ZN)", async () => {
    const coordinator = distributedCoordinator as unknown as {
      isHeld: jest.Mock;
      tryAcquireChannel: jest.Mock;
      releaseChannel: jest.Mock;
    };
    process.env.ENABLE_DISTRIBUTED_MODE = "true";
    try {
      coordinator.isHeld.mockReset().mockReturnValue(false);
      coordinator.tryAcquireChannel
        .mockReset()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      coordinator.releaseChannel.mockReset().mockResolvedValue(undefined);
      const service = new TwurpleChatService();
      const part = jest.fn();
      service["state"].chatClient = makeFakeChatClient({
        join: jest.fn().mockResolvedValue(undefined),
        part,
        quit: jest.fn(),
      });
      service["state"].isConnected = true;
      service["state"].ownChannelName = "owner_channel";

      await service.ensureOwnChannelJoined();

      expect(coordinator.tryAcquireChannel).toHaveBeenCalledTimes(2);
      expect(part).toHaveBeenCalledWith("owner_channel");
      expect(service.getStatus().channels).not.toContain("owner_channel");
      await service.disconnect();
    } finally {
      delete process.env.ENABLE_DISTRIBUTED_MODE;
      coordinator.isHeld.mockReset().mockReturnValue(false);
      coordinator.tryAcquireChannel.mockReset().mockResolvedValue(true);
      coordinator.releaseChannel.mockReset().mockResolvedValue(undefined);
    }
  });

  // expiresIn 為剩餘秒數，obtainmentTimestamp 須配現在時刻，
  // 兩者推回的到期時間應與 expiresAt 一致（配 updatedAt 會提早到期）
  it("pairs remaining-seconds expiresIn with current obtainmentTimestamp", async () => {
    const service = new TwurpleChatService();
    const provider = {
      onRefresh: jest.fn(),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });
    const expiresAt = new Date(Date.now() + 3600_000);
    (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({
      id: "token-1",
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt,
      updatedAt: new Date(Date.now() - 3 * 3600_000),
      streamer: { displayName: "Owner", channels: [{ channelName: "owner_channel" }] },
    });

    await service.initialize();

    const arg = provider.addUserForToken.mock.calls[0][0] as {
      expiresIn: number;
      obtainmentTimestamp: number;
    };
    expect(
      Math.abs(arg.obtainmentTimestamp + arg.expiresIn * 1000 - expiresAt.getTime())
    ).toBeLessThan(1000);
    await service.disconnect();
  });

  it("retries initialize on retryable timeout errors", async () => {
    const service = new TwurpleChatService();
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(new Error("Connect Timeout"))
      .mockResolvedValueOnce(undefined);

    await service.initialize(2, 1);

    expect(initSpy).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith("Twurple Chat", expect.stringContaining("初始化失敗"));
    await service.disconnect();
  });

  // TimeoutError（"timed out"）須走退避重試
  it("retries initialize on TimeoutError from addUserForToken (OW)", async () => {
    const service = new TwurpleChatService();
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(new TimeoutError("Chat addUserForToken timed out", 15000))
      .mockResolvedValueOnce(undefined);

    await service.initialize(2, 1);

    expect(initSpy).toHaveBeenCalledTimes(2);
    await service.disconnect();
  });

  it("stops initialize on non-retryable errors", async () => {
    const service = new TwurpleChatService();
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    ).mockRejectedValue(new Error("bad config"));

    await service.initialize(3, 1);

    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "連接 Twitch Chat 失敗",
      expect.any(Error)
    );
    await service.disconnect();
  });

  it("registers connect/disconnect callbacks and updates state", async () => {
    const service = new TwurpleChatService();
    let onDisconnect: ((manually: boolean, reason: Error | undefined) => void) | undefined;
    let onConnect: (() => void) | undefined;
    let onAuthSuccess: (() => void) | undefined;
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onAuthenticationFailure: jest.fn(),
      onTokenFetchFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn((cb: (manually: boolean, reason: Error | undefined) => void) => {
        onDisconnect = cb;
      }),
      onConnect: jest.fn((cb: () => void) => {
        onConnect = cb;
      }),
      onAuthenticationSuccess: jest.fn((cb: () => void) => {
        onAuthSuccess = cb;
      }),
      connect: jest.fn(),
      join: jest.fn(),
      part: jest.fn(),
      quit: jest.fn(),
    };

    service["state"].chatClient = fake(fakeChatClient);
    service["events"].setupEventHandlers();

    onDisconnect?.(false, new Error("socket down"));
    expect(service.getStatus().connected).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith("Twurple Chat", expect.stringContaining("已斷線"));

    // onConnect 只是 socket 連上，驗證成功才算 connected
    onConnect?.();
    expect(service.getStatus().connected).toBe(false);

    onAuthSuccess?.();
    expect(service.getStatus().connected).toBe(true);
    expect(logger.info).toHaveBeenCalledWith("Twurple Chat", "已連接/重連");

    // 同連線重複觸發不可重跑 rejoin（false→true 才觸發）
    (logger.info as jest.Mock).mockClear();
    onAuthSuccess?.();
    expect(logger.info).not.toHaveBeenCalledWith("Twurple Chat", "已連接/重連");

    await service.disconnect();
  });

  // 取 token 暫時性失敗（ircv3 quit、不自動重連）要斷線並排背景重試，
  // 不可停擺到有人登入或重啟
  it("onTokenFetchFailure disconnects and schedules retry (UR)", async () => {
    const service = new TwurpleChatService();
    let onTokenFetchFailure: ((error: Error) => void) | undefined;
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onAuthenticationFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn(),
      onConnect: jest.fn(),
      onAuthenticationSuccess: jest.fn(),
      onTokenFetchFailure: jest.fn((cb: (error: Error) => void) => {
        onTokenFetchFailure = cb;
      }),
      connect: jest.fn(),
      join: jest.fn(),
      part: jest.fn(),
      quit: jest.fn(),
    };
    service["state"].chatClient = fake(fakeChatClient);
    service["state"].currentTokenId = "token-1";
    const scheduleRetry = spyOnPrivate<ChatConnectionManager["scheduleRetry"]>(
      service["connection"],
      "scheduleRetry"
    ).mockImplementation(() => undefined);
    service["events"].setupEventHandlers();

    onTokenFetchFailure?.(Object.assign(new Error("validate 503"), { statusCode: 503 }));
    await Promise.resolve();
    await Promise.resolve();

    expect(fakeChatClient.quit).toHaveBeenCalledTimes(1);
    expect(service["state"].chatClient).toBeNull();
    expect(scheduleRetry).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it("joinChannel warns once when client not initialized", async () => {
    const service = new TwurpleChatService();

    await expect(service.joinChannel("abc")).resolves.toBe(false);
    await expect(service.joinChannel("abc")).resolves.toBe(false);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Twurple Chat",
      "聊天客戶端尚未初始化，請先登入 Twitch。"
    );
    await service.disconnect();
  });

  it("disconnect 後 chatClient 清為 null，joinChannel 只警告一次不洗版 (UM)", async () => {
    const service = new TwurpleChatService();
    const join = jest.fn().mockRejectedValue(new Error("quit client join"));
    const quit = jest.fn();
    service["state"].chatClient = makeFakeChatClient({ join, quit });
    service["state"].isConnected = true;
    const generationBefore = service["state"].connectionGeneration as number;

    await service.disconnect();

    expect(quit).toHaveBeenCalledTimes(1);
    expect(service["state"].chatClient).toBeNull();
    expect(service["state"].connectionGeneration).toBe(generationBefore + 1);
    // auto-join 反覆呼叫只會走未初始化的一次性警告，不再對已 quit 的
    // client 呼叫 join 逐頻道記 ERROR。
    await expect(service.joinChannel("abc")).resolves.toBe(false);
    await expect(service.joinChannel("def")).resolves.toBe(false);
    expect(join).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("joinChannel retries timeout and eventually succeeds", async () => {
    const service = new TwurpleChatService();
    const timeoutSpy = jest.spyOn(global, "setTimeout").mockImplementation((cb: TimerHandler) => {
      if (typeof cb === "function") cb();
      return 0 as unknown as NodeJS.Timeout;
    });
    const join = jest
      .fn()
      .mockRejectedValueOnce(new Error("Did not receive a reply"))
      .mockResolvedValueOnce(undefined);

    service["state"].chatClient = makeFakeChatClient({ join, quit: jest.fn() });

    await expect(service.joinChannel("#AbC")).resolves.toBe(true);

    expect(join).toHaveBeenCalledTimes(2);
    expect(service.getStatus().channels).toContain("abc");
    expect(logger.info).toHaveBeenCalledWith("Twurple Chat", "重試 1 次後成功加入頻道：abc");
    await service.disconnect();
    timeoutSpy.mockRestore();
  });

  it("joinChannel logs warn after max timeout retries", async () => {
    const service = new TwurpleChatService();
    const timeoutSpy = jest.spyOn(global, "setTimeout").mockImplementation((cb: TimerHandler) => {
      if (typeof cb === "function") cb();
      return 0 as unknown as NodeJS.Timeout;
    });
    const join = jest.fn().mockRejectedValue(new Error("Did not receive a reply"));

    service["state"].chatClient = makeFakeChatClient({ join, quit: jest.fn() });

    await expect(service.joinChannel("abc")).resolves.toBe(false);

    expect(join).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(
      "Twurple Chat",
      "加入頻道失敗：abc，重試 2 次後仍發生 IRC 逾時",
      expect.any(Error)
    );
    await service.disconnect();
    timeoutSpy.mockRestore();
  });

  it("leaveChannel logs error when part fails", async () => {
    const service = new TwurpleChatService();
    const part = jest.fn(() => {
      throw new Error("part failed");
    });

    service["state"].chatClient = makeFakeChatClient({ part, quit: jest.fn() });
    service["state"].channels.add("abc");

    await service.leaveChannel("#AbC");

    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "離開頻道失敗：abc",
      expect.any(Error)
    );
    await service.disconnect();
  });

  // A 逾時、B 共用 entry 成功，不送 PART
  it("shared pending join: timed-out caller does not PART after later caller succeeds (JK)", async () => {
    jest.useFakeTimers();
    try {
      const service = new TwurpleChatService();
      let resolveJoin: () => void = () => undefined;
      const join = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveJoin = resolve;
          })
      );
      const part = jest.fn();
      service["state"].chatClient = makeFakeChatClient({ join, part, quit: jest.fn() });

      const aPromise = service.joinChannel("shared");
      await jest.advanceTimersByTimeAsync(15_000);
      await expect(aPromise).resolves.toBe(false);

      const bPromise = service.joinChannel("shared");
      resolveJoin();
      await jest.advanceTimersByTimeAsync(0);
      await expect(bPromise).resolves.toBe(true);
      // setImmediate 的 PART 判斷
      await jest.advanceTimersByTimeAsync(10);

      expect(join).toHaveBeenCalledTimes(1);
      expect(part).not.toHaveBeenCalled();
      expect(service.getStatus().channels).toContain("shared");
      await service.disconnect();
    } finally {
      jest.useRealTimers();
    }
  });

  // 單一呼叫者逾時、晚到成功、未追蹤要 PART
  it("late join success after timeout parts untracked channel (JA)", async () => {
    jest.useFakeTimers();
    try {
      const service = new TwurpleChatService();
      let resolveJoin: () => void = () => undefined;
      const join = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveJoin = resolve;
          })
      );
      const part = jest.fn();
      service["state"].chatClient = makeFakeChatClient({ join, part, quit: jest.fn() });

      const aPromise = service.joinChannel("late");
      await jest.advanceTimersByTimeAsync(15_000);
      await expect(aPromise).resolves.toBe(false);

      resolveJoin();
      await jest.advanceTimersByTimeAsync(10);

      expect(part).toHaveBeenCalledWith("late");
      await service.disconnect();
    } finally {
      jest.useRealTimers();
    }
  });

  it("extract helpers return null on malformed payloads", async () => {
    const service = new TwurpleChatService();

    const badges = service["events"].extractBadges(
      fake({
        userInfo: {
          badges: {
            forEach: () => {
              throw new Error("badges error");
            },
          },
        },
      })
    );
    const emotes = service["events"].extractEmotes(
      fake({
        get emoteOffsets(): Map<string, string[]> {
          throw new Error("emotes error");
        },
      })
    );

    expect(badges).toBeNull();
    expect(emotes).toBeNull();
    await service.disconnect();
  });

  it("logs database lookup errors in getChannelId", async () => {
    const service = new TwurpleChatService();
    (prisma.channel.findFirst as jest.Mock).mockRejectedValueOnce(new Error("db boom"));

    const channelId = await service["heat"].getChannelId("demo");

    expect(channelId).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "查詢 channelId 失敗：demo",
      expect.any(Error)
    );
    await service.disconnect();
  });

  it("updates token in onRefresh callback", async () => {
    const service = new TwurpleChatService();
    let refreshCallback:
      | ((
          userId: string,
          data: { accessToken: string; refreshToken?: string; expiresIn?: number }
        ) => Promise<void>)
      | undefined;
    const provider = {
      onRefresh: jest.fn(
        (
          cb: (
            userId: string,
            data: { accessToken: string; refreshToken?: string; expiresIn?: number }
          ) => Promise<void>
        ) => {
          refreshCallback = cb;
        }
      ),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onAuthenticationFailure: jest.fn(),
      onTokenFetchFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn(),
      onConnect: jest.fn(),
      onAuthenticationSuccess: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      join: jest.fn().mockResolvedValue(undefined),
      part: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn(),
    };

    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });
    (importTwurpleChat as jest.Mock).mockResolvedValue({
      ChatClient: jest.fn().mockImplementation(() => fakeChatClient),
    });

    await service.initialize();
    await refreshCallback?.("u1", {
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresIn: 3600,
    });

    // info log 不帶 userId
    expect(logger.info).toHaveBeenCalledWith(
      "Twurple Chat",
      expect.stringContaining("Token 已刷新")
    );
    expect(JSON.stringify((logger.info as jest.Mock).mock.calls)).not.toContain("u1");
    expect(prisma.twitchToken.updateMany).toHaveBeenCalledTimes(1);
    expect(encryptToken).toHaveBeenCalledWith("new-access");
    expect(encryptToken).toHaveBeenCalledWith("new-refresh");

    await service.disconnect();
  });

  it("wires message/sub/gift/raid handlers through setupEventHandlers callbacks", async () => {
    const service = new TwurpleChatService();
    let onMessage:
      ((channel: string, user: string, text: string, msg: TwitchChatMessage) => void) | undefined;
    let onSub:
      | ((channel: string, user: string, subInfo: TwitchSubInfo, msg: TwitchUserNotice) => void)
      | undefined;
    let onResub:
      | ((channel: string, user: string, subInfo: TwitchSubInfo, msg: TwitchUserNotice) => void)
      | undefined;
    let onSubGift:
      | ((channel: string, user: string, subInfo: TwitchGiftSubInfo, msg: TwitchUserNotice) => void)
      | undefined;
    let onRaid:
      | ((channel: string, user: string, raidInfo: TwitchRaidInfo, msg: TwitchUserNotice) => void)
      | undefined;

    const fakeChatClient = makeFakeChatClient({
      onMessage: jest.fn(
        (cb: (channel: string, user: string, text: string, msg: TwitchChatMessage) => void) => {
          onMessage = cb;
        }
      ),
      onSub: jest.fn(
        (
          cb: (channel: string, user: string, subInfo: TwitchSubInfo, msg: TwitchUserNotice) => void
        ) => {
          onSub = cb;
        }
      ),
      onResub: jest.fn(
        (
          cb: (channel: string, user: string, subInfo: TwitchSubInfo, msg: TwitchUserNotice) => void
        ) => {
          onResub = cb;
        }
      ),
      onSubGift: jest.fn(
        (
          cb: (
            channel: string,
            user: string,
            subInfo: TwitchGiftSubInfo,
            msg: TwitchUserNotice
          ) => void
        ) => {
          onSubGift = cb;
        }
      ),
      onRaid: jest.fn(
        (
          cb: (
            channel: string,
            user: string,
            raidInfo: TwitchRaidInfo,
            msg: TwitchUserNotice
          ) => void
        ) => {
          onRaid = cb;
        }
      ),
      onDisconnect: jest.fn(),
      onConnect: jest.fn(),
      onAuthenticationSuccess: jest.fn(),
      connect: jest.fn(),
      join: jest.fn(),
      part: jest.fn(),
      quit: jest.fn(),
    });

    const messageSpy = spyOnPrivate<ChatEventHandlers["handleMessage"]>(
      service["events"],
      "handleMessage"
    ).mockImplementation(() => undefined);
    const subSpy = spyOnPrivate<ChatEventHandlers["handleSubscription"]>(
      service["events"],
      "handleSubscription"
    ).mockImplementation(() => undefined);
    const giftSpy = spyOnPrivate<ChatEventHandlers["handleGiftSub"]>(
      service["events"],
      "handleGiftSub"
    ).mockImplementation(() => undefined);
    const raidSpy = spyOnPrivate<ChatEventHandlers["handleRaid"]>(
      service["events"],
      "handleRaid"
    ).mockResolvedValue(undefined);

    service["state"].chatClient = fake(fakeChatClient);
    service["events"].setupEventHandlers();

    onMessage?.("#d", "u", "txt", fakeChatMessage({}));
    onSub?.("#d", "u", fakeSubInfo({ displayName: "x", message: "y" }), fakeUserNotice("u"));
    onResub?.("#d", "u2", fakeSubInfo({ displayName: "x2", message: "y2" }), fakeUserNotice("u2"));
    onSubGift?.(
      "#d",
      "g",
      fakeGiftSubInfo({ displayName: "t", gifterDisplayName: "gd" }),
      fakeUserNotice("g")
    );
    await onRaid?.("#d", "r", fake({ viewerCount: 3, displayName: "rd" }), fakeUserNotice("r"));

    expect(messageSpy).toHaveBeenCalledTimes(1);
    expect(subSpy).toHaveBeenCalledTimes(2);
    expect(giftSpy).toHaveBeenCalledTimes(1);
    expect(raidSpy).toHaveBeenCalledTimes(1);

    await service.disconnect();
  });

  it("joinChannel logs non-timeout errors without retrying", async () => {
    const service = new TwurpleChatService();
    // 頻道被封時 Twurple 以字串碼 reject，不是 Error
    const join = jest.fn().mockRejectedValue("msg_banned");

    service["state"].chatClient = makeFakeChatClient({ join, quit: jest.fn() });
    await expect(service.joinChannel("abc")).resolves.toBe(false);

    expect(join).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith("Twurple Chat", "加入頻道失敗：abc", "msg_banned");
    await service.disconnect();
  });

  it("leaveChannel succeeds and removes channel from set", async () => {
    const service = new TwurpleChatService();
    const part = jest.fn().mockResolvedValue(undefined);

    service["state"].chatClient = makeFakeChatClient({ part, quit: jest.fn() });
    service["state"].channels.add("abc");

    await service.leaveChannel("#AbC");

    expect(part).toHaveBeenCalledWith("abc");
    expect(service.getStatus().channels).not.toContain("abc");
    await service.disconnect();
  });

  it("logs async heat-check errors for message/sub/gift paths", async () => {
    const service = new TwurpleChatService();
    spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockRejectedValue(new Error("heat async failed"));

    service["events"].handleMessage(
      "#demo",
      "u",
      "hello",
      fakeChatMessage({ userId: "u1", displayName: "U", bits: 0, date: new Date() })
    );
    service["events"].handleSubscription(
      "#demo",
      "u",
      fakeSubInfo({ displayName: "U", message: "m" }),
      null
    );
    service["events"].handleGiftSub(
      "#demo",
      "u",
      fakeGiftSubInfo({ displayName: "Target", gifterDisplayName: "Gifter" }),
      null
    );

    await Promise.resolve();

    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "檢查聊天室熱度時發生錯誤",
      expect.any(Error)
    );
    await service.disconnect();
  });

  it("handles subscription/gift parsing failures", async () => {
    const service = new TwurpleChatService();
    (viewerMessageRepository.saveMessage as jest.Mock)
      .mockImplementationOnce(() => {
        throw new Error("sub fail");
      })
      .mockImplementationOnce(() => {
        throw new Error("gift fail");
      });

    service["events"].handleSubscription(
      "#demo",
      "u",
      fakeSubInfo({ displayName: "U", message: "m" }),
      null
    );
    service["events"].handleGiftSub(
      "#demo",
      "u",
      fakeGiftSubInfo({ displayName: "Target", gifterDisplayName: "Gifter" }),
      null
    );

    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "處理訂閱事件失敗",
      expect.any(Error)
    );
    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "處理贈送訂閱事件失敗",
      expect.any(Error)
    );
    await service.disconnect();
  });

  it("limits timestamp overflow and adjusts start index", async () => {
    const service = new TwurpleChatService();
    const channelName = "overflow-channel";
    const timestamps = Array.from({ length: 1001 }, (_, i) => i + 1);

    service["heat"].messageTimestamps.set(channelName, timestamps);
    service["heat"].heatWindowStartIndex.set(channelName, 10);

    await service["heat"].checkChatHeat(channelName, "fresh");

    const nextTimestamps = service["heat"].messageTimestamps.get(channelName) as number[];
    const startIndex = service["heat"].heatWindowStartIndex.get(channelName);

    expect(nextTimestamps.length).toBeLessThanOrEqual(1000);
    expect(startIndex).toBeGreaterThanOrEqual(0);
    await service.disconnect();
  });

  it("handles raid path errors", async () => {
    const service = new TwurpleChatService();
    spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockRejectedValue(new Error("raid heat failed"));
    spyOnPrivate<ChatHeatTracker["getChannelId"]>(
      service["heat"],
      "getChannelId"
    ).mockResolvedValue("c1");

    await service["events"].handleRaid(
      "#demo",
      "raider",
      { viewerCount: 5, displayName: "Raider" },
      null
    );

    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "處理 Raid 事件失敗",
      expect.any(Error)
    );
    await service.disconnect();
  });

  it("executes cleanup interval callback", async () => {
    jest.useFakeTimers();
    const cleanupSpy = spyOnPrivate<ChatHeatTracker["cleanupStaleHeatData"]>(
      ChatHeatTracker.prototype,
      "cleanupStaleHeatData"
    ).mockImplementation(() => undefined);
    const service = new TwurpleChatService();

    jest.advanceTimersByTime(30_001);

    expect(cleanupSpy).toHaveBeenCalled();
    await service.disconnect();
    cleanupSpy.mockRestore();
  });

  it("initializeInternal returns early when token exists but refreshToken is null", async () => {
    const service = new TwurpleChatService();
    (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValueOnce({
      id: "token-2",
      accessToken: "a2",
      refreshToken: null,
      streamer: { displayName: "Owner", channels: [{ channelName: "owner_channel" }] },
    });

    // The null-refreshToken check lives in initialize(), which picks the
    // token and passes it to initializeInternal(tokenRecord); go through initialize() so the
    // mocked token is actually consumed instead of leaking into later tests.
    await service.initialize();

    expect(logger.warn).toHaveBeenCalledWith(
      "Twurple Chat",
      "資料庫中找不到可用的使用者 Token，請先登入 Twitch。聊天室監聽已停用。"
    );
    await service.disconnect();
  });

  it("onRefresh leaves refreshToken untouched and nulls expiresAt when fields missing", async () => {
    const service = new TwurpleChatService();
    let refreshCallback:
      | ((
          userId: string,
          data: { accessToken: string; refreshToken?: string; expiresIn?: number }
        ) => Promise<void>)
      | undefined;
    const provider = {
      onRefresh: jest.fn(
        (
          cb: (
            userId: string,
            data: { accessToken: string; refreshToken?: string; expiresIn?: number }
          ) => Promise<void>
        ) => {
          refreshCallback = cb;
        }
      ),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onAuthenticationFailure: jest.fn(),
      onTokenFetchFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn(),
      onConnect: jest.fn(),
      onAuthenticationSuccess: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      join: jest.fn().mockResolvedValue(undefined),
      part: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn(),
    };

    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });
    (importTwurpleChat as jest.Mock).mockResolvedValue({
      ChatClient: jest.fn().mockImplementation(() => fakeChatClient),
    });

    await service.initialize();
    await refreshCallback?.("u2", {
      accessToken: "new-access-2",
    });

    // refresh 缺失不再把初始化抓到的舊加密值寫回（可能蓋掉
    // 較新的 token），統一 undefined 不覆寫；expiresAt 仍寫 null
    const updateManyCalls = (prisma.twitchToken.updateMany as jest.Mock).mock.calls;
    const written = updateManyCalls[updateManyCalls.length - 1][0].data;
    expect(written.refreshToken).toBeUndefined();
    expect(written.expiresAt).toBeNull();
    expect(written.status).toBe("active");
    expect(written.lastValidatedAt).toEqual(expect.any(Date));
    await service.disconnect();
  });

  it("setupEventHandlers returns immediately when chat client is null", async () => {
    const service = new TwurpleChatService();
    service["state"].chatClient = null;

    expect(() => service["events"].setupEventHandlers()).not.toThrow();
    await service.disconnect();
  });

  it("disconnect handler does not warn on manual disconnect", async () => {
    const service = new TwurpleChatService();
    let onDisconnect: ((manually: boolean, reason: Error | undefined) => void) | undefined;
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onAuthenticationFailure: jest.fn(),
      onTokenFetchFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn((cb: (manually: boolean, reason: Error | undefined) => void) => {
        onDisconnect = cb;
      }),
      onConnect: jest.fn(),
      onAuthenticationSuccess: jest.fn(),
      connect: jest.fn(),
      join: jest.fn(),
      part: jest.fn(),
      quit: jest.fn(),
    };

    service["state"].chatClient = fake(fakeChatClient);
    service["events"].setupEventHandlers();

    onDisconnect?.(true, new Error("manual"));

    expect(logger.warn).not.toHaveBeenCalledWith("Twurple Chat", expect.stringContaining("已斷線"));
    await service.disconnect();
  });

  it("joinChannel skips when channel already joined", async () => {
    const service = new TwurpleChatService();
    const join = jest.fn();

    service["state"].chatClient = makeFakeChatClient({ join, quit: jest.fn() });
    service["state"].channels.add("abc");

    await expect(service.joinChannel("#AbC")).resolves.toBe(true);

    expect(join).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it("re-joins tracked channels after reconnect", async () => {
    const service = new TwurpleChatService();
    let onConnect: (() => void) | undefined;
    let onAuthSuccess: (() => void) | undefined;
    const join = jest.fn().mockResolvedValue(undefined);
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onAuthenticationFailure: jest.fn(),
      onTokenFetchFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn(),
      onConnect: jest.fn((cb: () => void) => {
        onConnect = cb;
      }),
      onAuthenticationSuccess: jest.fn((cb: () => void) => {
        onAuthSuccess = cb;
      }),
      connect: jest.fn(),
      join,
      part: jest.fn(),
      quit: jest.fn(),
    };

    service["state"].chatClient = fake(fakeChatClient);
    service["state"].channels.add("abc");
    service["state"].channels.add("def");
    service["events"].setupEventHandlers();

    // socket 連上不 rejoin，驗證成功才 rejoin
    onConnect?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(join).not.toHaveBeenCalled();

    onAuthSuccess?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(join).toHaveBeenCalledWith("abc");
    expect(join).toHaveBeenCalledWith("def");
    await service.disconnect();
  });

  // rejoinTrackedChannels 拆分前鎖定分散式取鎖/世代/stop 競態語意
  describe("rejoinTrackedChannels distributed locking (XS)", () => {
    const coordinator = distributedCoordinator as unknown as {
      isHeld: jest.Mock;
      tryAcquireChannel: jest.Mock;
      releaseChannel: jest.Mock;
    };

    function makeService(join: jest.Mock, part: jest.Mock = jest.fn()) {
      const service = new TwurpleChatService();
      service["state"].chatClient = makeFakeChatClient({ join, part, quit: jest.fn() });
      service["state"].channels.add("abc");
      return service;
    }

    beforeEach(() => {
      process.env.ENABLE_DISTRIBUTED_MODE = "true";
      coordinator.isHeld.mockReset().mockReturnValue(false);
      coordinator.tryAcquireChannel.mockReset().mockResolvedValue(true);
      coordinator.releaseChannel.mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
      delete process.env.ENABLE_DISTRIBUTED_MODE;
    });

    it("removes channel without joining when lock acquisition fails", async () => {
      coordinator.tryAcquireChannel.mockResolvedValue(false);
      const join = jest.fn().mockResolvedValue(undefined);
      const service = makeService(join);

      await service["channelManager"].rejoinTrackedChannels();

      expect(join).not.toHaveBeenCalled();
      expect(service["state"].channels.has("abc")).toBe(false);
      expect(service["state"].reconnectInFlight).toBe(false);
      await service.disconnect();
    });

    it("aborts without deleting channel when generation changes during lock acquisition", async () => {
      const join = jest.fn().mockResolvedValue(undefined);
      const service = makeService(join);
      coordinator.tryAcquireChannel.mockImplementation(async () => {
        service["state"].connectionGeneration += 1;
        return false;
      });

      await service["channelManager"].rejoinTrackedChannels();

      expect(join).not.toHaveBeenCalled();
      expect(service["state"].channels.has("abc")).toBe(true);
      // 舊世代 finally 不可清新世代的旗標
      expect(service["state"].reconnectInFlight).toBe(true);
      await service.disconnect();
    });

    it("releases newly acquired lock when channel stopped during lock acquisition", async () => {
      const join = jest.fn().mockResolvedValue(undefined);
      const service = makeService(join);
      coordinator.tryAcquireChannel.mockImplementation(async () => {
        service["state"].channels.delete("abc");
        return true;
      });

      await service["channelManager"].rejoinTrackedChannels();

      expect(join).not.toHaveBeenCalled();
      expect(coordinator.releaseChannel).toHaveBeenCalledWith("abc");
      await service.disconnect();
    });

    it("deletes channel and releases lock when join fails", async () => {
      const join = jest.fn().mockRejectedValue(new Error("join failed"));
      const service = makeService(join);

      await service["channelManager"].rejoinTrackedChannels();

      expect(service["state"].channels.has("abc")).toBe(false);
      expect(coordinator.releaseChannel).toHaveBeenCalledWith("abc");
      expect(service["state"].reconnectInFlight).toBe(false);
      await service.disconnect();
    });

    it("aborts and keeps channel when generation changes during join", async () => {
      const service = makeService(jest.fn());
      service["state"].chatClient!.join = jest.fn(async () => {
        service["state"].connectionGeneration += 1;
      });

      await service["channelManager"].rejoinTrackedChannels();

      expect(service["state"].channels.has("abc")).toBe(true);
      expect(coordinator.releaseChannel).not.toHaveBeenCalled();
      expect(service["state"].reconnectInFlight).toBe(true);
      await service.disconnect();
    });

    it("deletes channel and parts when lock is lost after join", async () => {
      coordinator.tryAcquireChannel.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const join = jest.fn().mockResolvedValue(undefined);
      const part = jest.fn();
      const service = makeService(join, part);

      await service["channelManager"].rejoinTrackedChannels();

      expect(join).toHaveBeenCalledWith("abc");
      expect(service["state"].channels.has("abc")).toBe(false);
      expect(part).toHaveBeenCalledWith("abc");
      await service.disconnect();
    });

    // join 後重新取鎖的 await 期間世代改變（disconnect/重連，新世代
    // 已重新追蹤），舊流程不可刪新追蹤、不可對新 client 送 PART
    it("keeps channel and does not part when generation changes during post-join reacquire", async () => {
      const join = jest.fn().mockResolvedValue(undefined);
      const part = jest.fn();
      const service = makeService(join, part);
      coordinator.tryAcquireChannel.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        service["state"].connectionGeneration += 1;
        return false;
      });

      await service["channelManager"].rejoinTrackedChannels();

      expect(join).toHaveBeenCalledWith("abc");
      expect(service["state"].channels.has("abc")).toBe(true);
      expect(part).not.toHaveBeenCalled();
      // 舊世代 finally 不可清新世代的旗標
      expect(service["state"].reconnectInFlight).toBe(true);
      await service.disconnect();
    });

    // 重新取鎖成功但期間世代已變，同樣不可 PART/放鎖（新世代沿用）
    it("does not part or release when generation changes during successful post-join reacquire", async () => {
      const join = jest.fn().mockResolvedValue(undefined);
      const part = jest.fn();
      const service = makeService(join, part);
      coordinator.tryAcquireChannel.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        service["state"].connectionGeneration += 1;
        return true;
      });

      await service["channelManager"].rejoinTrackedChannels();

      expect(service["state"].channels.has("abc")).toBe(true);
      expect(part).not.toHaveBeenCalled();
      expect(coordinator.releaseChannel).not.toHaveBeenCalled();
      await service.disconnect();
    });

    // 原本持有鎖、join 期間遺失、重新取鎖期間被 stop：
    // stop 看到未持有不會放鎖，reacquired 的鎖須由本流程放掉
    it("releases reacquired lock when channel stopped during post-join reacquire", async () => {
      const join = jest.fn().mockResolvedValue(undefined);
      const part = jest.fn();
      const service = makeService(join, part);
      coordinator.isHeld.mockReturnValueOnce(true).mockReturnValue(false);
      coordinator.tryAcquireChannel.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        service["state"].channels.delete("abc");
        return true;
      });

      await service["channelManager"].rejoinTrackedChannels();

      expect(part).toHaveBeenCalledWith("abc");
      expect(coordinator.releaseChannel).toHaveBeenCalledWith("abc");
      await service.disconnect();
    });

    // join 前取鎖成功但期間世代已變，不可在新連線上送 JOIN、不放鎖
    it("does not join when generation changes during pre-join lock acquisition", async () => {
      const join = jest.fn().mockResolvedValue(undefined);
      const service = makeService(join);
      coordinator.tryAcquireChannel.mockImplementation(async () => {
        service["state"].connectionGeneration += 1;
        return true;
      });

      await service["channelManager"].rejoinTrackedChannels();

      expect(join).not.toHaveBeenCalled();
      expect(service["state"].channels.has("abc")).toBe(true);
      expect(coordinator.releaseChannel).not.toHaveBeenCalled();
      await service.disconnect();
    });

    it("parts and releases newly acquired lock when channel stopped during join", async () => {
      const part = jest.fn();
      const service = makeService(jest.fn(), part);
      service["state"].chatClient!.join = jest.fn(async () => {
        service["state"].channels.delete("abc");
      });

      await service["channelManager"].rejoinTrackedChannels();

      expect(part).toHaveBeenCalledWith("abc");
      expect(coordinator.releaseChannel).toHaveBeenCalledWith("abc");
      await service.disconnect();
    });
  });

  it("leaveChannel returns early when chat client is missing", async () => {
    const service = new TwurpleChatService();

    await expect(service.leaveChannel("abc")).resolves.toBeUndefined();
    await service.disconnect();
  });

  it("leaveChannel does not call part when channel not joined", async () => {
    const service = new TwurpleChatService();
    const part = jest.fn();

    service["state"].chatClient = makeFakeChatClient({ part, quit: jest.fn() });

    await service.leaveChannel("abc");

    expect(part).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it("parses cheer message type and bits amount", async () => {
    const service = new TwurpleChatService();
    const heatSpy = spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);

    service["events"].handleMessage(
      "#demo",
      "u",
      "cheer",
      fakeChatMessage({ userId: "u1", displayName: "U", bits: 100 })
    );

    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledWith(
      "demo",
      expect.objectContaining({
        messageType: "CHEER",
        bitsAmount: 100,
      })
    );
    expect(heatSpy).toHaveBeenCalledWith("demo", "cheer");
    await service.disconnect();
  });

  it("extract helpers return null for empty collections", async () => {
    const service = new TwurpleChatService();

    const badges = service["events"].extractBadges(
      fake({
        userInfo: { badges: new Map<string, string>() },
      })
    );
    const emotes = service["events"].extractEmotes(
      fake({ emoteOffsets: new Map<string, unknown>() })
    );

    expect(badges).toBeNull();
    expect(emotes).toBeNull();
    await service.disconnect();
  });

  it("disconnect clears cleanup interval and maps even without chat client", async () => {
    const service = new TwurpleChatService();

    service["heat"].messageTimestamps.set("a", [1]);
    service["heat"].lastHeatAlert.set("a", 1);
    service["heat"].channelIdCache.set("a", "id");
    service["state"].chatClient = null;

    await service.disconnect();

    expect(service["heat"].cleanupInterval).toBeNull();
    expect(service["heat"].messageTimestamps.size).toBe(1);
    expect(service["heat"].lastHeatAlert.size).toBe(1);
    expect(service["heat"].channelIdCache.size).toBe(1);
  });

  it("startCleanupInterval works when timer has no unref", async () => {
    const setIntervalSpy = jest
      .spyOn(global, "setInterval")
      .mockImplementation((cb: TimerHandler) => {
        if (typeof cb === "function") cb();
        return {} as unknown as NodeJS.Timeout;
      });

    const service = new TwurpleChatService();

    expect(setIntervalSpy).toHaveBeenCalled();
    await service.disconnect();
    setIntervalSpy.mockRestore();
  });

  it("cleanupStaleHeatData keeps active channels and does not log when no cleanup", async () => {
    const service = new TwurpleChatService();
    const activeNow = Date.now();

    service["heat"].messageTimestamps.set("active", [activeNow]);
    service["heat"].lastHeatAlert.set("active", activeNow);

    service["heat"].cleanupStaleHeatData();

    expect(service["heat"].messageTimestamps.has("active")).toBe(true);
    expect(service["heat"].lastHeatAlert.has("active")).toBe(true);
    expect(logger.debug).not.toHaveBeenCalledWith(
      "Twurple Chat",
      expect.stringContaining("Cleaned up heat data")
    );
    await service.disconnect();
  });

  it("cleanupStaleHeatData removes empty timestamp channels", async () => {
    const service = new TwurpleChatService();

    service["heat"].messageTimestamps.set("empty", []);
    service["heat"].lastHeatAlert.set("empty", Date.now());

    service["heat"].cleanupStaleHeatData();

    expect(service["heat"].messageTimestamps.has("empty")).toBe(false);
    expect(service["heat"].lastHeatAlert.has("empty")).toBe(false);
    await service.disconnect();
  });

  it("getChannelId still caches when oldest key is undefined", async () => {
    const service = new TwurpleChatService();
    const fakeCache = {
      size: 500,
      get: jest.fn().mockReturnValue(undefined),
      set: jest.fn(),
      delete: jest.fn(),
      keys: jest.fn(() => ({ next: () => ({ value: undefined }) })),
    };

    service["heat"].channelIdCache = fake(fakeCache);
    (prisma.channel.findFirst as jest.Mock).mockResolvedValueOnce({ id: "cached-id" });

    const id = await service["heat"].getChannelId("Demo");

    expect(id).toBe("cached-id");
    expect(fakeCache.delete).not.toHaveBeenCalled();
    expect(fakeCache.set).toHaveBeenCalledWith("demo", "cached-id");
    await service.disconnect();
  });

  it("initialize logs error after exhausting retryable attempts", async () => {
    const service = new TwurpleChatService();
    // 只立即觸發短退避延遲；token 查詢的 30 秒 withTimeout
    // timer 若也立即觸發，查詢會先逾時、走不到 initializeInternal。
    const realSetTimeout = global.setTimeout;
    const timeoutSpy = jest
      .spyOn(global, "setTimeout")
      .mockImplementation((cb: TimerHandler, delay?: number) => {
        if (delay !== undefined && delay >= 1000) {
          return realSetTimeout(cb as () => void, delay);
        }
        if (typeof cb === "function") cb();
        return 0 as unknown as NodeJS.Timeout;
      });
    // Restore in finally: if an assertion fails, a leaked immediate-invoke setTimeout spy
    // would break every later test in this file.
    try {
      const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
        service["connection"],
        "initializeInternal"
      ).mockRejectedValue(new Error("ETIMEDOUT"));

      await service.initialize(2, 1);

      expect(initSpy).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenCalledWith(
        "Twurple Chat",
        "連接 Twitch Chat 失敗",
        expect.any(Error)
      );
    } finally {
      timeoutSpy.mockRestore();
    }
    await service.disconnect();
  });

  it("initialize handles non-Error thrown values", async () => {
    const service = new TwurpleChatService();
    spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    ).mockRejectedValue("UND_ERR timeout");

    await service.initialize(1, 1);

    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "連接 Twitch Chat 失敗",
      "UND_ERR timeout"
    );
    await service.disconnect();
  });

  it("initializeInternal passes null expiresIn and skips auto-join when no channel", async () => {
    const service = new TwurpleChatService();
    // 舊 ownChannelName 殘留也要清掉，驗證成功後不可 join 舊頻道
    service["state"].ownChannelName = "stale_channel";
    let onAuthSuccess: (() => void) | undefined;
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onAuthenticationFailure: jest.fn(),
      onTokenFetchFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn(),
      onConnect: jest.fn(),
      onAuthenticationSuccess: jest.fn((cb: () => void) => {
        onAuthSuccess = cb;
      }),
      connect: jest.fn().mockResolvedValue(undefined),
      join: jest.fn(),
      part: jest.fn(),
      quit: jest.fn(),
    };
    const provider = {
      onRefresh: jest.fn(),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };

    // initializeInternal takes the picked token record as an argument
    // instead of querying it; pass it directly (a findFirst once-value would leak).
    const tokenRecord = {
      id: "token-3",
      accessToken: "a3",
      refreshToken: "r3",
      expiresAt: null,
      updatedAt: new Date(),
      streamer: { displayName: "Owner", channels: [] },
    };
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });
    (importTwurpleChat as jest.Mock).mockResolvedValue({
      ChatClient: jest.fn().mockImplementation(() => fakeChatClient),
    });

    await service["connection"].initializeInternal(fake(tokenRecord));

    expect(provider.addUserForToken).toHaveBeenCalledWith(
      expect.objectContaining({ expiresIn: null }),
      ["chat"]
    );
    expect(service["state"].ownChannelName).toBeNull();

    // 真的觸發驗證成功，仍不可 join（無頻道）。
    // 用微任務 flush：本檔有 fake timers 洩漏的既有測試，
    // setImmediate 在此會被 fake 擋住
    onAuthSuccess?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(service.getStatus().connected).toBe(true);
    expect(fakeChatClient.join).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it("uses fallback fields in subscription/gift/raid parsing", async () => {
    const service = new TwurpleChatService();
    const heatSpy = spyOnPrivate<ChatHeatTracker["checkChatHeat"]>(
      service["heat"],
      "checkChatHeat"
    ).mockResolvedValue(undefined);
    spyOnPrivate<ChatHeatTracker["getChannelId"]>(
      service["heat"],
      "getChannelId"
    ).mockResolvedValue("channel-xyz");

    service["events"].handleSubscription(
      "#demo",
      "fallback-user",
      fakeSubInfo({ displayName: "" }),
      fakeUserNotice("msg-user")
    );
    service["events"].handleGiftSub(
      "#demo",
      "gift-user",
      fakeGiftSubInfo({ displayName: "", gifterDisplayName: "" }),
      fakeUserNotice("gift-msg-user")
    );
    await service["events"].handleRaid(
      "#demo",
      "raid-user",
      { viewerCount: 7, displayName: "" },
      null
    );

    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledWith(
      "demo",
      expect.objectContaining({
        viewerId: "msg-user",
        displayName: "fallback-user",
        messageText: "",
      })
    );
    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledWith(
      "demo",
      expect.objectContaining({
        viewerId: "gift-msg-user",
        displayName: "gift-user",
        messageText: "Gifted sub",
      })
    );
    expect(viewerMessageRepository.saveMessage).toHaveBeenCalledWith(
      "demo",
      expect.objectContaining({
        displayName: "raid-user",
      })
    );
    expect(heatSpy).toHaveBeenCalledWith("demo", "Raid from raid-user");
    await service.disconnect();
  });

  it("extract helpers handle missing badge/emote data", async () => {
    const service = new TwurpleChatService();

    const badges = service["events"].extractBadges(fake({ userInfo: {} }));
    const emotes = service["events"].extractEmotes(fake({}));

    expect(badges).toBeNull();
    expect(emotes).toBeNull();
    await service.disconnect();
  });

  it("extractEmotes returns null when size positive but forEach yields no ids", async () => {
    const service = new TwurpleChatService();
    const emotes = service["events"].extractEmotes(
      fake({
        emoteOffsets: {
          size: 1,
          forEach: () => undefined,
        },
      })
    );

    expect(emotes).toBeNull();
    await service.disconnect();
  });

  // 同一表情在一則訊息出現多次要逐次計（emoteOffsets 位置陣列長度）
  it("extractEmotes counts repeated occurrences of the same emote (UO)", async () => {
    const service = new TwurpleChatService();
    const emotes = service["events"].extractEmotes(
      fake({
        emoteOffsets: new Map<string, string[]>([
          ["25", ["0-4", "6-10", "12-16"]],
          ["1902", ["18-22"]],
        ]),
      })
    );

    expect(emotes).toEqual(["25", "25", "25", "1902"]);
    await service.disconnect();
  });

  it("checkChatHeat handles zero overflowCount branch", async () => {
    const service = new TwurpleChatService();
    const channelName = "zero-overflow";
    let lengthRead = 0;
    const spliceMock = jest.fn();
    const fakeTimestamps: number[] = new Proxy([Date.now()], {
      get(target, prop, receiver) {
        if (prop === "length") {
          lengthRead += 1;
          if (lengthRead === 1) return 1001;
          if (lengthRead === 2) return 1000;
          return 1;
        }
        if (prop === "splice") return spliceMock;
        if (prop === "push") return jest.fn();
        return Reflect.get(target, prop, receiver);
      },
    });

    service["heat"].messageTimestamps.set(channelName, fakeTimestamps);
    service["heat"].heatWindowStartIndex.set(channelName, 0);

    await service["heat"].checkChatHeat(channelName, "x");

    expect(spliceMock).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it("checkChatHeat uses default start index when overflow occurs and index missing", async () => {
    const service = new TwurpleChatService();
    const channelName = "overflow-default-index";
    const timestamps = Array.from({ length: 1001 }, (_, i) => Date.now() - 1000 + i);

    service["heat"].messageTimestamps.set(channelName, timestamps);
    service["heat"].heatWindowStartIndex.delete(channelName);

    await service["heat"].checkChatHeat(channelName, "x");

    expect(service["heat"].heatWindowStartIndex.get(channelName)).toBe(0);
    await service.disconnect();
  });

  it("disconnect skips interval clear when cleanupInterval is null", async () => {
    const service = new TwurpleChatService();

    service["heat"].cleanupInterval = null;
    const quit = jest.fn();
    service["state"].chatClient = makeFakeChatClient({ quit });

    await service.disconnect();

    // disconnect 後 chatClient 清為 null，quit 以事前捕捉的 mock 驗證。
    expect(quit).toHaveBeenCalledTimes(1);
    expect(service["state"].chatClient).toBeNull();
  });

  it("getStatus reflects channels and connected flag", async () => {
    const service = new TwurpleChatService();

    service["state"].isConnected = true;
    service["state"].channels.add("a");
    service["state"].channels.add("b");

    expect(service.getStatus()).toEqual({
      connected: true,
      channels: ["a", "b"],
      channelCount: 2,
    });
    await service.disconnect();
  });
});

describe("TwurpleChatService token picking and retry (M5)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "csecret";
    (importTwurpleChat as jest.Mock).mockResolvedValue({
      ChatClient: jest.fn().mockImplementation(() => ({
        onMessage: jest.fn(),
        onAction: jest.fn(),
        onTokenFetchFailure: jest.fn(),
        onSub: jest.fn(),
        onResub: jest.fn(),
        onSubGift: jest.fn(),
        onRaid: jest.fn(),
        onDisconnect: jest.fn(),
        onConnect: jest.fn(),
        onAuthenticationSuccess: jest.fn(),
        onAuthenticationFailure: jest.fn(),
        connect: jest.fn().mockResolvedValue(undefined),
        join: jest.fn().mockResolvedValue(undefined),
        part: jest.fn().mockResolvedValue(undefined),
        quit: jest.fn(),
      })),
    });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => ({
        onRefresh: jest.fn(),
        onRefreshFailure: jest.fn(),
        addUserForToken: jest.fn().mockResolvedValue(undefined),
      })),
    });
    (decryptToken as jest.Mock).mockImplementation((v: string) => `dec:${v}`);
    (encryptToken as jest.Mock).mockImplementation((v: string) => `enc:${v}`);
    (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({
      id: "token-1",
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt: new Date(Date.now() + 3600_000),
      updatedAt: new Date(Date.now() - 1000),
      streamer: {
        displayName: "Owner",
        channels: [{ channelName: "owner_channel" }],
      },
    });
    (prisma.twitchToken.update as jest.Mock).mockResolvedValue(undefined);
    (prisma.twitchToken.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    // 世代守衛讀列預設仍是 token-1 的 r1（各測試可覆寫）
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "r1",
    });
    (refreshAndPersistToken as jest.Mock).mockReset();
  });

  it("only picks active streamer tokens, newest first", async () => {
    const service = new TwurpleChatService();
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    ).mockImplementation(async () => {
      service["state"].isConnected = true;
    });

    await service.initialize();

    // 連線成功即非不可用
    expect(service.isUnavailable()).toBe(false);
    expect(prisma.twitchToken.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          refreshToken: { not: null },
          ownerType: "streamer",
          status: "active",
        }),
        orderBy: { updatedAt: "desc" },
      })
    );
    expect(initSpy).toHaveBeenCalledTimes(1);
    await service.disconnect();
  });

  it("pins the bot to TWITCH_CHAT_BOT_STREAMER_ID when set", async () => {
    process.env.TWITCH_CHAT_BOT_STREAMER_ID = "streamer-9";
    const service = new TwurpleChatService();
    spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    ).mockResolvedValue(undefined);

    await service.initialize();

    expect(prisma.twitchToken.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ streamerId: "streamer-9" }),
      })
    );
    await service.disconnect();
  });

  // 未指定 bot 擁有者時不得借用任一登入者的 token。
  it("disables chat listening in production when TWITCH_CHAT_BOT_STREAMER_ID is unset", async () => {
    delete process.env.TWITCH_CHAT_BOT_STREAMER_ID;
    process.env.NODE_ENV = "production";
    // production 下就算開了開發開關也要忽略
    process.env.TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN = "true";
    const service = new TwurpleChatService();
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    );
    // 初始化前（啟動中）不算不可用，避免剛啟動誤報 degraded
    expect(service.isUnavailable()).toBe(false);

    await service.initialize();

    // 停用後回報不可用，/api/health 據此標 degraded
    expect(service.isUnavailable()).toBe(true);
    expect(prisma.twitchToken.findFirst).not.toHaveBeenCalled();
    expect(initSpy).not.toHaveBeenCalled();
    expect(service["connection"].retryTimer).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "Twurple Chat",
      expect.stringContaining("未設定 TWITCH_CHAT_BOT_STREAMER_ID")
    );
    await service.disconnect();
  });

  it("disables chat listening in development without the explicit dev opt-in", async () => {
    delete process.env.TWITCH_CHAT_BOT_STREAMER_ID;
    process.env.NODE_ENV = "development";
    const service = new TwurpleChatService();

    await service.initialize();

    expect(prisma.twitchToken.findFirst).not.toHaveBeenCalled();
    expect(service.getStatus().connected).toBe(false);
    await service.disconnect();
  });

  it("falls back to any streamer token only with the dev opt-in outside production", async () => {
    delete process.env.TWITCH_CHAT_BOT_STREAMER_ID;
    process.env.NODE_ENV = "development";
    process.env.TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN = "true";
    const service = new TwurpleChatService();
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    ).mockResolvedValue(undefined);

    await service.initialize();

    const where = (prisma.twitchToken.findFirst as jest.Mock).mock.calls[0][0].where;
    expect(where).not.toHaveProperty("streamerId");
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Twurple Chat",
      expect.stringContaining("TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN=true")
    );
    await service.disconnect();
  });

  it("marks the auth-failed token INVALID and tries the next token", async () => {
    const service = new TwurpleChatService();
    (prisma.twitchToken.findFirst as jest.Mock)
      .mockResolvedValueOnce({
        id: "token-1",
        accessToken: "a1",
        refreshToken: "r1",
        expiresAt: new Date(Date.now() + 3600_000),
        updatedAt: new Date(),
        streamer: { displayName: "A", channels: [] },
      })
      .mockResolvedValueOnce({
        id: "token-2",
        accessToken: "a2",
        refreshToken: "r2",
        expiresAt: new Date(Date.now() + 3600_000),
        updatedAt: new Date(),
        streamer: { displayName: "B", channels: [] },
      });
    const authError = new Error("invalid token");
    authError.name = "InvalidTokenError";
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(authError)
      .mockResolvedValueOnce(undefined);

    await service.initialize();

    expect(initSpy).toHaveBeenCalledTimes(2);
    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
      where: { id: "token-1", refreshToken: "r1", status: { not: "revoked" } },
      data: { status: "invalid", failureCount: undefined },
    });
    // 第二次挑選排除已失敗的 token-1。
    expect((prisma.twitchToken.findFirst as jest.Mock).mock.calls[1][0].where).toEqual(
      expect.objectContaining({ id: { notIn: ["token-1"] } })
    );
    await service.disconnect();
  });

  // auth 失敗標記 superseded（別路徑已換新 pair）同一 id
  // 再選一次拿新 pair，不被 triedTokenIds 排除等 5 分鐘。
  it("reselects the same token once when the invalid mark is superseded (AAR)", async () => {
    const service = new TwurpleChatService();
    const authError = new Error("invalid token");
    authError.name = "InvalidTokenError";
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(authError)
      .mockResolvedValueOnce(undefined);
    // 列上 refresh 已是別路徑的新值，標記 superseded
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "r-other",
    });

    await service.initialize();

    expect(initSpy).toHaveBeenCalledTimes(2);
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
    expect((prisma.twitchToken.findFirst as jest.Mock).mock.calls[1][0].where).not.toEqual(
      expect.objectContaining({ id: { notIn: ["token-1"] } })
    );
    await service.disconnect();
  });

  // addUserForToken 逾時（底層未取消、可能已輪替 refresh 且
  // 晚到成功）後同 token 重試拿 auth 400，不可當失效證據標 INVALID
  // （歧義降級）；走既有退避重試，晚到 onRefresh 落庫後
  // 下一圈 pick 拿到新 pair 即可成功。
  it("does not mark INVALID on auth error after addUserForToken timeout, retries (ABW)", async () => {
    jest.useRealTimers(); // 前測 fake timers 未還原，退避 delay 需真 timer
    const service = new TwurpleChatService();
    const authError = Object.assign(new Error("invalid token dec:r1"), {
      name: "InvalidTokenError",
      statusCode: 400,
    });
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(new TimeoutError("Chat addUserForToken timed out", 15000))
      .mockRejectedValueOnce(authError)
      .mockResolvedValueOnce(undefined);

    await service.initialize(3, 1);

    expect(initSpy).toHaveBeenCalledTimes(3);
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
    // 歧義 warn 只帶 tokenId 與錯誤分類，不帶 refresh 明文/原始 Error
    const warnCalls = JSON.stringify((logger.warn as jest.Mock).mock.calls);
    expect(warnCalls).toContain("token-1");
    expect(warnCalls).not.toContain("dec:r1");
    await service.disconnect();
  });

  // 歧義 auth 用完重試額度走既有收尾（排背景重試），不標
  // INVALID、不誤印「請先登入」；收尾 error 只記分類不記原始 Error。
  it("ambiguous auth exhausting retries schedules retry without marking (ABW)", async () => {
    jest.useRealTimers(); // 前測 fake timers 未還原，退避 delay 需真 timer
    const service = new TwurpleChatService();
    const authError = () =>
      Object.assign(new Error("invalid token dec:r1"), {
        name: "InvalidTokenError",
        statusCode: 400,
      });
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(new TimeoutError("Chat addUserForToken timed out", 15000))
      .mockRejectedValueOnce(authError())
      .mockRejectedValueOnce(authError());

    await service.initialize(3, 1);

    expect(initSpy).toHaveBeenCalledTimes(3);
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
    expect(service["connection"].retryTimer).not.toBeNull();
    const warnCalls = JSON.stringify((logger.warn as jest.Mock).mock.calls);
    expect(warnCalls).not.toContain("請先登入");
    expect(logger.error).toHaveBeenCalledWith("Twurple Chat", "連接 Twitch Chat 失敗", {
      name: "InvalidTokenError",
      statusCode: 400,
    });
    expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain("dec:r1");
    await service.disconnect();
  });

  // 歧義記錄在實例層跨 initialize 存活（登入後 30 秒的
  // initialize 可能早於 5 分鐘背景重試），auth 錯誤不刷新記錄，
  // 滿 CHAT_RETRY_DELAY_MS 後單純 auth 錯誤照標 INVALID 收斂。
  it("ambiguous record survives across initialize and expires after 5 minutes (ABW)", async () => {
    const service = new TwurpleChatService();
    let now = Date.now();
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    const authError = () =>
      Object.assign(new Error("invalid token"), { name: "InvalidTokenError", statusCode: 400 });
    const initSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(new TimeoutError("Chat addUserForToken timed out", 15000))
      .mockRejectedValueOnce(authError())
      .mockRejectedValueOnce(authError())
      .mockRejectedValueOnce(authError());
    try {
      await service.initialize(1, 1); // 逾時、無重試額度，記錄歧義
      await service.initialize(1, 1); // 立刻再來：歧義 auth 不標
      expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();

      now += 4 * 60 * 1000;
      await service.initialize(1, 1); // 4 分鐘：仍歧義（auth 不刷新 at）
      expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();

      now += 2 * 60 * 1000;
      // 標記後排除 token-1 再挑：mock 不看 exclude，給 null 收尾
      (prisma.twitchToken.findFirst as jest.Mock)
        .mockResolvedValueOnce({
          id: "token-1",
          accessToken: "a1",
          refreshToken: "r1",
          expiresAt: new Date(now + 3600_000),
          updatedAt: new Date(now),
          streamer: { displayName: "Owner", channels: [] },
        })
        .mockResolvedValueOnce(null);
      await service.initialize(1, 1); // 滿 5 分鐘：單純 auth 照標
      expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
        where: { id: "token-1", refreshToken: "r1", status: { not: "revoked" } },
        data: { status: "invalid", failureCount: undefined },
      });
      expect(initSpy).toHaveBeenCalledTimes(4);
    } finally {
      nowSpy.mockRestore();
      await service.disconnect();
    }
  });

  // Connect Timeout 屬連線階段、請求未送達，不算歧義；
  // 其後 auth 錯誤照標 INVALID（歧義範圍只限 TimeoutError）。
  it("marks INVALID on auth error after Connect Timeout (ABW)", async () => {
    jest.useRealTimers(); // 前測 fake timers 未還原，退避 delay 需真 timer
    const service = new TwurpleChatService();
    const authError = Object.assign(new Error("invalid token"), {
      name: "InvalidTokenError",
      statusCode: 400,
    });
    spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(new Error("Connect Timeout"))
      .mockRejectedValueOnce(authError)
      .mockResolvedValueOnce(undefined);

    await service.initialize(3, 1);

    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
      where: { id: "token-1", refreshToken: "r1", status: { not: "revoked" } },
      data: { status: "invalid", failureCount: undefined },
    });
    await service.disconnect();
  });

  // 歧義記錄認 tokenId——token-1 逾時後換到 token-2 的
  // auth 錯誤照標 token-2，不被 token-1 的歧義遮蔽。
  it("ambiguous record does not shield a different token (ABW)", async () => {
    jest.useRealTimers(); // 前測 fake timers 未還原，退避 delay 需真 timer
    const service = new TwurpleChatService();
    (prisma.twitchToken.findFirst as jest.Mock)
      .mockResolvedValueOnce({
        id: "token-1",
        accessToken: "a1",
        refreshToken: "r1",
        expiresAt: new Date(Date.now() + 3600_000),
        updatedAt: new Date(),
        streamer: { displayName: "A", channels: [] },
      })
      .mockResolvedValueOnce({
        id: "token-2",
        accessToken: "a2",
        refreshToken: "r2",
        expiresAt: new Date(Date.now() + 3600_000),
        updatedAt: new Date(),
        streamer: { displayName: "B", channels: [] },
      });
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "r2",
    });
    const authError = Object.assign(new Error("invalid token"), {
      name: "InvalidTokenError",
      statusCode: 400,
    });
    spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    )
      .mockRejectedValueOnce(new TimeoutError("Chat addUserForToken timed out", 15000))
      .mockRejectedValueOnce(authError)
      .mockResolvedValueOnce(undefined);

    await service.initialize(3, 1);

    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
      where: { id: "token-2", refreshToken: "r2", status: { not: "revoked" } },
      data: { status: "invalid", failureCount: undefined },
    });
    await service.disconnect();
  });

  it("schedules a background retry when no token is available, cleared by disconnect", async () => {
    jest.useFakeTimers();
    try {
      const service = new TwurpleChatService();
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue(null);

      await service.initialize();

      expect(service["connection"].retryTimer).not.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        "Twurple Chat",
        "資料庫中找不到可用的使用者 Token，請先登入 Twitch。聊天室監聽已停用。"
      );

      // 5 分鐘後重試：仍然沒有 token，再排一次。
      await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(service["connection"].retryTimer).not.toBeNull();

      await service.disconnect();
      expect(service["connection"].retryTimer).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("onRefresh writes status active and failureCount 0", async () => {
    const service = new TwurpleChatService();
    let onRefresh: ((userId: string, data: unknown) => Promise<void>) | undefined;
    const provider = {
      onRefresh: jest.fn((cb: (userId: string, data: unknown) => Promise<void>) => {
        onRefresh = cb;
      }),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });

    await service.initialize();
    expect(onRefresh).toBeDefined();

    await onRefresh!("user-1", {
      accessToken: "na",
      refreshToken: "nr",
      expiresIn: 3600,
      obtainmentTimestamp: Date.now(),
    });

    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "token-1", refreshToken: "r1", status: { not: "revoked" } },
        data: expect.objectContaining({ status: "active", failureCount: 0 }),
      })
    );
    await service.disconnect();
  });

  it("onRefresh tolerates the token row being replaced (updateMany count 0)", async () => {
    const service = new TwurpleChatService();
    let onRefresh: ((userId: string, data: unknown) => Promise<void>) | undefined;
    const provider = {
      onRefresh: jest.fn((cb: (userId: string, data: unknown) => Promise<void>) => {
        onRefresh = cb;
      }),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });
    // 列已被重新登入換掉：updateMany 回 count 0，不應丟 P2025 炸掉 callback
    (prisma.twitchToken.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

    await service.initialize();
    // onRefresh 回調改 void wrapper（Twurple 不 await），呼叫後等微任務完成
    void onRefresh!("user-1", {
      accessToken: "na",
      refreshToken: "nr",
      expiresIn: 3600,
      obtainmentTimestamp: Date.now(),
    });
    await new Promise((resolve) => setImmediate(resolve));
    await service.disconnect();
  });

  // onRefresh DB 失敗不外拋、只記 log
  it("onRefresh DB failure is caught and logged, not unhandled (JM)", async () => {
    const service = new TwurpleChatService();
    let onRefresh: ((userId: string, data: unknown) => Promise<void>) | undefined;
    const provider = {
      onRefresh: jest.fn((cb: (userId: string, data: unknown) => Promise<void>) => {
        onRefresh = cb;
      }),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });
    (prisma.twitchToken.updateMany as jest.Mock).mockRejectedValue(
      Object.assign(new Error("permission denied"), { code: "P2002" })
    );

    await service.initialize();
    // onRefresh 回調改 void wrapper（Twurple 不 await），呼叫後等微任務完成
    void onRefresh!("user-1", {
      accessToken: "na",
      refreshToken: "nr",
      expiresIn: 3600,
      obtainmentTimestamp: Date.now(),
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.error).toHaveBeenCalledWith(
      "Twurple Chat",
      "刷新後 Token 寫入 DB 失敗",
      expect.any(Error)
    );
    await service.disconnect();
  });

  it("onRefreshFailure marks the token INVALID on auth errors and schedules a retry", async () => {
    const service = new TwurpleChatService();
    let onRefreshFailure: ((userId: string, error: Error) => Promise<void>) | undefined;
    const provider = {
      onRefresh: jest.fn(),
      onRefreshFailure: jest.fn((cb: (userId: string, error: Error) => Promise<void>) => {
        onRefreshFailure = cb;
      }),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    };
    (importTwurpleAuth as jest.Mock).mockResolvedValue({
      RefreshingAuthProvider: jest.fn().mockImplementation(() => provider),
    });

    await service.initialize();
    expect(onRefreshFailure).toBeDefined();

    const authError = new Error("invalid token");
    authError.name = "InvalidTokenError";
    // callback 改 void wrapper，await 只等同步段，需 flush 微任務
    await onRefreshFailure!("user-1", authError);
    await new Promise((resolve) => setImmediate(resolve));

    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
      where: { id: "token-1", refreshToken: "r1", status: { not: "revoked" } },
      data: { status: "invalid", failureCount: undefined },
    });
    expect(service["connection"].retryTimer).not.toBeNull();
    await service.disconnect();
  });

  it("onAuthenticationFailure marks the token INVALID and schedules a retry", async () => {
    const service = new TwurpleChatService();
    let onAuthFailure: ((text: string, retryCount: number) => void) | undefined;
    let onAuthSuccess: (() => void) | undefined;
    const fakeChatClient = {
      onMessage: jest.fn(),
      onAction: jest.fn(),
      onTokenFetchFailure: jest.fn(),
      onSub: jest.fn(),
      onResub: jest.fn(),
      onSubGift: jest.fn(),
      onRaid: jest.fn(),
      onDisconnect: jest.fn(),
      onConnect: jest.fn(),
      onAuthenticationSuccess: jest.fn((cb: () => void) => {
        onAuthSuccess = cb;
      }),
      onAuthenticationFailure: jest.fn((cb: (text: string, retryCount: number) => void) => {
        onAuthFailure = cb;
      }),
      connect: jest.fn().mockResolvedValue(undefined),
      join: jest.fn().mockResolvedValue(undefined),
      part: jest.fn().mockResolvedValue(undefined),
      quit: jest.fn(),
    };
    (importTwurpleChat as jest.Mock).mockResolvedValue({
      ChatClient: jest.fn().mockImplementation(() => fakeChatClient),
    });

    await service.initialize();
    // 驗證成功前未連線，成功後才 connected
    expect(service.getStatus().connected).toBe(false);
    onAuthSuccess?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(service.getStatus().connected).toBe(true);
    expect(onAuthFailure).toBeDefined();

    // 列上已無 refresh token：直接標 INVALID（known=null 世代守衛）
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: null,
    });
    onAuthFailure!("Login authentication failed", 1);
    // handler 是 async（void 呼叫），等一個 tick。
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
      where: { id: "token-1", refreshToken: null, status: { not: "revoked" } },
      data: { status: "invalid", failureCount: undefined },
    });
    expect(service.getStatus().connected).toBe(false);
    expect(fakeChatClient.quit).toHaveBeenCalled();
    expect(service["connection"].retryTimer).not.toBeNull();
    await service.disconnect();
  });

  // 驗證失敗先 refresh——成功/未定論不可標 INVALID，確定失效才標，
  // refresh 期間換 token 不可斷新 client。舊測試 findUnique 恆 null 只走到標 INVALID。
  describe("onAuthenticationFailure refresh-first branches (UU)", () => {
    const setup = async () => {
      const service = new TwurpleChatService();
      let onAuthFailure: ((text: string, retryCount: number) => void) | undefined;
      const fakeChatClient = {
        onMessage: jest.fn(),
        onAction: jest.fn(),
        onTokenFetchFailure: jest.fn(),
        onSub: jest.fn(),
        onResub: jest.fn(),
        onSubGift: jest.fn(),
        onRaid: jest.fn(),
        onDisconnect: jest.fn(),
        onConnect: jest.fn(),
        onAuthenticationSuccess: jest.fn(),
        onAuthenticationFailure: jest.fn((cb: (text: string, retryCount: number) => void) => {
          onAuthFailure = cb;
        }),
        connect: jest.fn().mockResolvedValue(undefined),
        join: jest.fn().mockResolvedValue(undefined),
        part: jest.fn().mockResolvedValue(undefined),
        quit: jest.fn(),
      };
      (importTwurpleChat as jest.Mock).mockResolvedValue({
        ChatClient: jest.fn().mockImplementation(() => fakeChatClient),
      });
      (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
        refreshToken: "enc-r1",
      });
      await service.initialize();
      expect(onAuthFailure).toBeDefined();
      const fire = async () => {
        onAuthFailure!("Login authentication failed", 1);
        await new Promise((resolve) => setTimeout(resolve, 10));
      };
      return { service, fakeChatClient, fire };
    };
    const invalidUpdate = {
      where: { id: "token-1", refreshToken: "enc-r1", status: { not: "revoked" } },
      data: { status: "invalid", failureCount: undefined },
    };

    it("refresh success keeps token active and schedules retry", async () => {
      (refreshAndPersistToken as jest.Mock).mockResolvedValue({
        accessToken: "na",
        expiresIn: 3600,
      });
      const { service, fakeChatClient, fire } = await setup();
      await fire();
      expect(refreshAndPersistToken).toHaveBeenCalledWith("token-1", "enc-r1");
      expect(prisma.twitchToken.updateMany).not.toHaveBeenCalledWith(invalidUpdate);
      expect(fakeChatClient.quit).toHaveBeenCalled();
      expect(service["connection"].retryTimer).not.toBeNull();
      await service.disconnect();
    });

    it("refresh token definitively invalid marks INVALID", async () => {
      (refreshAndPersistToken as jest.Mock).mockRejectedValue(
        new RefreshTokenInvalidError("Refresh token is invalid or expired")
      );
      const { service, fire } = await setup();
      await fire();
      expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith(invalidUpdate);
      expect(service["connection"].retryTimer).not.toBeNull();
      await service.disconnect();
    });

    it("transient refresh failure keeps token and schedules retry", async () => {
      (refreshAndPersistToken as jest.Mock).mockRejectedValue(
        new Error("Failed to refresh access token: 503")
      );
      const { service, fire } = await setup();
      await fire();
      expect(prisma.twitchToken.updateMany).not.toHaveBeenCalledWith(invalidUpdate);
      expect(service["connection"].retryTimer).not.toBeNull();
      await service.disconnect();
    });

    it("token swapped during refresh does not disconnect the new client", async () => {
      const { service, fakeChatClient, fire } = await setup();
      (refreshAndPersistToken as jest.Mock).mockImplementation(async () => {
        service["state"].currentTokenId = "token-2";
        return { accessToken: "na", expiresIn: 3600 };
      });
      await fire();
      expect(fakeChatClient.quit).not.toHaveBeenCalled();
      expect(service["connection"].retryTimer).toBeNull();
      await service.disconnect();
    });

    // findUnique 永不返回時 30 秒逾時，handlingAuthFailure
    // 清除、照常斷線排重試，不標 INVALID。
    it("findUnique 永不返回：30 秒逾時後照常排重試 (ZE)", async () => {
      const { service, fire } = await setup();
      (prisma.twitchToken.findUnique as jest.Mock).mockImplementationOnce(
        () => new Promise(() => undefined)
      );
      jest.useFakeTimers();
      try {
        const firing = fire();
        await jest.advanceTimersByTimeAsync(30_010);
        await firing;
        expect(service["connection"].handlingAuthFailure).toBe(false);
        expect(prisma.twitchToken.updateMany).not.toHaveBeenCalledWith(invalidUpdate);
        expect(service["connection"].retryTimer).not.toBeNull();
      } finally {
        jest.useRealTimers();
      }
      await service.disconnect();
    });

    // markTokenInvalid 寫入永不返回時 30 秒逾時只 log 返回，
    // 不擋 auth 失敗換 token 迴圈。
    it("markTokenInvalid 永不返回：30 秒逾時返回 (ZE)", async () => {
      const service = new TwurpleChatService();
      (prisma.twitchToken.updateMany as jest.Mock).mockImplementationOnce(
        () => new Promise(() => undefined)
      );
      jest.useFakeTimers();
      try {
        const marking = service["connection"].markTokenInvalid("token-1", new Set(["dec:r1"]));
        await jest.advanceTimersByTimeAsync(30_000);
        await marking;
        expect(logger.error).toHaveBeenCalledWith(
          "Twurple Chat",
          expect.stringContaining("標記 token token-1 為 invalid 失敗"),
          expect.objectContaining({ message: "markTokenInvalid timed out" })
        );
      } finally {
        jest.useRealTimers();
      }
      await service.disconnect();
    });

    // 登入先觸發 initialize 卡住時 server 看門狗會被解除，
    // initializing 超過 5 分鐘 isUnavailable 必須回 true。
    it("initializing 卡住超過 5 分鐘 isUnavailable 為 true (ZE)", async () => {
      const service = new TwurpleChatService();
      spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
        service["connection"],
        "initializeInternal"
      ).mockImplementation(() => new Promise(() => undefined));
      void service.initialize();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(service["connection"].initializing).toBe(true);
      expect(service.isUnavailable()).toBe(false);

      service["connection"].initializingSince = Date.now() - 5 * 60_000 - 1;
      expect(service.isUnavailable()).toBe(true);
      // 已連線時重建卡住不算不可用（舊 client 仍在監聽）
      service["state"].isConnected = true;
      expect(service.isUnavailable()).toBe(false);
      await service.disconnect();
    });
  });
});

// 拆分前補鎖定測試——disconnect 有 client 時的
// 清理、舊 client 事件守衛、已連線且 token 有效時 initialize 直接返回，
// 三條路徑原先無測試覆蓋，拆分漏搬也會全綠。
describe("TwurpleChatService ADT split locking", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("disconnect with client clears channels, pendingJoins and heat maps (ADT)", async () => {
    const service = new TwurpleChatService();
    const quit = jest.fn();
    service["state"].chatClient = makeFakeChatClient({ quit });
    service["state"].isConnected = true;
    service["state"].channels.add("demo");
    service["state"].pendingJoins.set("demo", {
      promise: Promise.resolve(),
      generation: 0,
      waiters: 0,
      claimed: false,
    });
    service["heat"].messageTimestamps.set("demo", [1]);
    service["heat"].heatWindowStartIndex.set("demo", 0);
    service["heat"].lastHeatAlert.set("demo", 1);
    service["heat"].channelIdCache.set("demo", "id-1");
    const generationBefore = service["state"].connectionGeneration as number;

    await service.disconnect();

    expect(quit).toHaveBeenCalledTimes(1);
    expect(service["state"].chatClient).toBeNull();
    expect(service["state"].isConnected).toBe(false);
    expect(service["state"].channels.size).toBe(0);
    expect(service["state"].pendingJoins.size).toBe(0);
    expect(service["heat"].messageTimestamps.size).toBe(0);
    expect(service["heat"].heatWindowStartIndex.size).toBe(0);
    expect(service["heat"].lastHeatAlert.size).toBe(0);
    expect(service["heat"].channelIdCache.size).toBe(0);
    expect(service["state"].connectionGeneration).toBe(generationBefore + 1);
    expect(service["heat"].cleanupInterval).toBeNull();
  });

  it("stale client events are ignored after client swap (ADT)", async () => {
    const service = new TwurpleChatService();
    let onMessage: ((...args: unknown[]) => void) | undefined;
    const fakeClient = makeFakeChatClient({
      onMessage: jest.fn((cb: (...args: unknown[]) => void) => {
        onMessage = cb;
      }) as never,
    });
    service["state"].chatClient = fake(fakeClient);
    const handleSpy = spyOnPrivate<ChatEventHandlers["handleMessage"]>(
      service["events"],
      "handleMessage"
    );
    service["events"].setupEventHandlers();

    // 換上新 client 後，舊 client 的事件不可再進 handleMessage
    service["state"].chatClient = makeFakeChatClient({ quit: jest.fn() });
    onMessage?.("#demo", "alice", "hello", { userInfo: { userId: "u1" } });

    expect(handleSpy).not.toHaveBeenCalled();
    await service.disconnect();
  });

  it("initialize returns early when connected and token still active (ADT)", async () => {
    const service = new TwurpleChatService();
    service["state"].chatClient = makeFakeChatClient({ quit: jest.fn() });
    service["state"].isConnected = true;
    service["state"].currentTokenId = "token-1";
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({ status: "active" });
    const internalSpy = spyOnPrivate<ChatConnectionManager["initializeInternal"]>(
      service["connection"],
      "initializeInternal"
    );

    await service.initialize();

    expect(internalSpy).not.toHaveBeenCalled();
    expect(service["connection"].retryTimer).toBeNull();
    await service.disconnect();
  });
  // join 逾時以型別/錯誤碼判斷（isIrcReplyTimeoutError），前提是
  // Twurple 的 rejection 形狀不變：逾時 reject plain Error 並廣播
  // "twurple_timeout" 字串碼、被封/停用 reject 字串碼。套件升版
  // 改形狀時此測試紅燈，提醒更新相容層。
  it("Twurple join rejection 形狀仍為逾時 plain Error + twurple_timeout 碼", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const candidates = [
      path.join(__dirname, "../../../../node_modules/@twurple/chat/lib/ChatClient.js"),
      path.join(__dirname, "../../../node_modules/@twurple/chat/lib/ChatClient.js"),
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    expect(found).toBeTruthy();
    const source = fs.readFileSync(found as string, "utf8");
    expect(source).toContain("reject(new Error(");
    expect(source).toContain("'twurple_timeout'");
    expect(source).toContain("case 'msg_banned':");
  });
});
