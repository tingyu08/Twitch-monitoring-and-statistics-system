import { createHash } from "crypto";
import { fake, spyOnPrivate } from "../../../test-helpers/private-access";
jest.mock("../../db/prisma", () => ({
  prisma: {
    viewer: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
    },
    channel: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
  },
}));

jest.mock("../websocket.gateway", () => ({
  webSocketGateway: {
    emitViewerStats: jest.fn(),
    emitViewerStatsBatch: jest.fn(),
  },
}));

jest.mock("../../utils/cache-manager", () => ({
  CacheTTL: { SHORT: 30, LONG: 600 },
  cacheManager: {
    get: jest.fn().mockReturnValue(null),
    set: jest.fn(),
    delete: jest.fn(),
    getKeyEpoch: jest.fn().mockReturnValue(0),
    invalidateTag: jest.fn().mockResolvedValue(0),
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../watch-time.service", () => ({
  // 回傳 true = 成功，false = 失敗（以前回 void）
  updateViewerWatchTime: jest.fn().mockResolvedValue(true),
}));

import { prisma } from "../../db/prisma";
import { webSocketGateway } from "../websocket.gateway";
import { cacheManager } from "../../utils/cache-manager";
import { logger } from "../../utils/logger";
import { updateViewerWatchTime } from "../watch-time.service";
import { ViewerMessageRepository, WATCH_TIME_PENDING_MAX } from "../viewer-message.repository";
import { buildMessageFingerprint } from "../viewer-message-fingerprint";
import { resolveViewerIds } from "../viewer-message-lookup";
import type { MessageBuffer } from "../viewer-message-buffer";
import type { ViewerLookupBatcher } from "../viewer-message-lookup";

describe("ViewerMessageRepository flush batch emits", () => {
  const txExecuteRaw = jest.fn();
  const txQueryRaw = jest.fn();

  // 假 DB 不執行 SQL：不合格觀眾只在資格查詢真的帶有對應條件時才排除。
  // 不可寫死排除，否則條件被刪掉、那位觀眾該漏進來時測試仍會過。
  const conditionExcluding = new Map([
    ["viewer-paused", '"collectionPaused" = false'],
    ["viewer-anonymized", '"isAnonymized" = false'],
  ]);

  // tx 內的 $queryRaw 依 SQL 文字分流。資格查詢回傳 IN 清單裡
  // 的 id（扣掉上表被 SQL 條件排除者）；INSERT 回傳足夠的 dedup key
  //（測試批最多 4 則，10 個一定夠，persistedBatch 走整批分支）。
  function collectBareWords(value: unknown, out: string[] = []): string[] {
    if (typeof value === "string") {
      if (/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)) out.push(value);
      return out;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectBareWords(item, out);
      return out;
    }
    // tx.$queryRaw receives a Prisma.Sql instance (not an array); its bound
    // parameters live in its own `values` property.
    if (value && typeof value === "object") {
      for (const item of Object.values(value)) collectBareWords(item, out);
    }
    return out;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    // lookup 改微批次 findMany，與 resolveViewerIds 共用同一
    // mock，依 select 是否含 consentedAt 分流。lookup 預設每個 id 都已同意，
    // resolve 預設查無（訊息 viewerId 已解析時不會被呼叫）。
    (prisma.viewer.findMany as jest.Mock).mockImplementation(
      async (args: { where: { twitchUserId: { in: string[] } }; select: object }) => {
        if ("consentedAt" in args.select) {
          return args.where.twitchUserId.in.map((twitchUserId) => ({
            id: "viewer-1",
            twitchUserId,
            consentedAt: new Date("2026-02-01T00:00:00.000Z"),
            consentVersion: 2,
            privacyConsent: null,
          }));
        }
        return [];
      }
    );
    (prisma.viewer.upsert as jest.Mock).mockResolvedValue({ id: "viewer-1" });
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "channel-1" });
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { id: "channel-1", channelName: "demo" },
    ]);
    // prisma.$queryRaw 只剩 watch-time 待辦
    // 補撈在用，預設表裡沒有待辦；個別測試自行覆寫回傳列。
    (prisma.$queryRaw as jest.Mock).mockImplementation(async (...args: unknown[]) => {
      const sqlText = JSON.stringify(args);
      if (sqlText.includes("watch_time_recalc_queue")) {
        return [];
      }
      return [{ messageDedupKey: "k1" }, { messageDedupKey: "k2" }, { messageDedupKey: "k3" }];
    });
    txQueryRaw.mockImplementation(async (...args: unknown[]) => {
      const sqlText = JSON.stringify(args);
      if (sqlText.includes("FROM viewers")) {
        const eligibilitySql = (args[0] as { strings: string[] }).strings.join("?");
        return collectBareWords(args)
          .filter((id) => {
            const condition = conditionExcluding.get(id);
            return condition === undefined || !eligibilitySql.includes(condition);
          })
          .map((id) => ({ id }));
      }
      if (sqlText.includes("INSERT INTO viewer_channel_messages")) {
        return Array.from({ length: 10 }, (_, i) => ({ messageDedupKey: `k${i + 1}` }));
      }
      return [];
    });
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: Record<string, unknown>) => Promise<unknown>) =>
        callback({
          $executeRaw: txExecuteRaw,
          $queryRaw: txQueryRaw,
        })
    );
    txExecuteRaw.mockResolvedValue(1);
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it("uses batched socket event for multi-channel updates of same viewer", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");

    const batch = [
      {
        viewerId: "v1",
        channelId: "c1",
        messageText: "a",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
      {
        viewerId: "v1",
        channelId: "c2",
        messageText: "b",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 1,
        retryCount: 0,
      },
      {
        viewerId: "v2",
        channelId: "c3",
        messageText: "c",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ];

    const ok = await repo["flushBatch"](batch);

    expect(ok).toBe(true);
    // INSERT 移進 tx；清除標記查詢，
    // tx.$queryRaw 共 3 次（資格檢查 + 清除標記 + INSERT）。
    // tx.$executeRaw 含 advisory lock + 3 個 upsert；
    // 之後 2 個 viewer 的鎖合併為單一語句；加 watch-time 重算
    // 待辦 INSERT，共 5 次。
    expect(txQueryRaw).toHaveBeenCalledTimes(3);
    expect(txExecuteRaw).toHaveBeenCalledTimes(5);
    const queueInsert = txExecuteRaw.mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .find((text: string) => text.includes("INSERT INTO watch_time_recalc_queue"));
    expect(queueInsert).toContain("ON CONFLICT DO NOTHING");

    expect(webSocketGateway.emitViewerStatsBatch).toHaveBeenCalledWith(
      "v1",
      expect.arrayContaining([
        { channelId: "c1", messageCountDelta: 1 },
        { channelId: "c2", messageCountDelta: 1 },
      ])
    );
    expect(webSocketGateway.emitViewerStats).toHaveBeenCalledWith("v2", {
      channelId: "c3",
      messageCountDelta: 1,
    });

    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("viewer:v1");
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("viewer:v2");
  });

  it("keeps single-channel viewer update as single socket event", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");

    const batch = [
      {
        viewerId: "v1",
        channelId: "c1",
        messageText: "a",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
      {
        viewerId: "v1",
        channelId: "c1",
        messageText: "b",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 2,
        retryCount: 0,
      },
    ];

    await repo["flushBatch"](batch);

    expect(webSocketGateway.emitViewerStatsBatch).not.toHaveBeenCalled();
    expect(webSocketGateway.emitViewerStats).toHaveBeenCalledWith("v1", {
      channelId: "c1",
      messageCountDelta: 2,
    });
  });

  it("defers watch time recalculation until background flush", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");

    const batch = [
      {
        viewerId: "v1",
        channelId: "c1",
        messageText: "a",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
      {
        viewerId: "v1",
        channelId: "c1",
        messageText: "b",
        messageType: "CHAT" as const,
        timestamp: new Date("2026-02-26T10:05:00.000Z"),
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
      {
        viewerId: "v1",
        channelId: "c2",
        messageText: "c",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ];

    await repo["flushBatch"](batch);

    expect(updateViewerWatchTime).not.toHaveBeenCalled();

    // debounce 由 5 秒拉長到 60 秒
    await jest.advanceTimersByTimeAsync(5000);
    expect(updateViewerWatchTime).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(55_000);

    expect(updateViewerWatchTime).toHaveBeenCalledTimes(2);
    expect(updateViewerWatchTime).toHaveBeenCalledWith(
      "v1",
      "c1",
      new Date("2026-02-26T00:00:00.000Z"),
      {
        allowOverwrite: true,
      }
    );
    expect(updateViewerWatchTime).toHaveBeenCalledWith(
      "v1",
      "c2",
      new Date("2026-02-26T00:00:00.000Z"),
      {
        allowOverwrite: true,
      }
    );
  });

  it("returns false and requeues the whole batch when the transaction fails (M6 all-or-nothing)", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");

    const batch = [
      {
        viewerId: "v9",
        channelId: "c9",
        messageText: "x",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ];

    // INSERT + 聚合在同一個 tx 裡，tx 失敗時什麼都沒落地，
    // 整批重排（舊的 lifetime 備援重試已刪除，那是另一條繞過資格檢查的寫入路徑）。
    (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("aggregate failed"));

    const ok = await repo["flushBatch"](batch);

    expect(ok).toBe(false);
    expect(repo["buffer"].retryBuffer).toHaveLength(1);
    expect(repo["buffer"].retryBuffer[0]!.message.retryCount).toBe(1);
    expect(cacheManager.invalidateTag).not.toHaveBeenCalledWith("viewer:v9");
    expect(webSocketGateway.emitViewerStats).not.toHaveBeenCalled();
    expect(webSocketGateway.emitViewerStatsBatch).not.toHaveBeenCalled();
    // tx 失敗時 fingerprint 不 mark，下一輪重排後 DB dedup 會再擋一次。
    const fingerprint = buildMessageFingerprint(batch[0]!);
    expect(repo["fingerprints"].recentMessageFingerprints.has(fingerprint)).toBe(false);
    // 獨立的 lifetime 備援重試已刪除：頂層 $executeRaw 不再被呼叫。
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("returns false and pushes message into retry buffer when raw insert fails", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");

    const batch = [
      {
        viewerId: "vr",
        channelId: "cr",
        messageText: "retry-me",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ];

    // INSERT 已移進 tx；只讓 INSERT 失敗（資格檢查走預設 mock）。
    const defaultTxQueryRaw = (txQueryRaw as jest.Mock).getMockImplementation();
    (txQueryRaw as jest.Mock).mockImplementation(async (...args: unknown[]) => {
      if (JSON.stringify(args).includes("INSERT INTO viewer_channel_messages")) {
        throw new Error("insert failed");
      }
      return (defaultTxQueryRaw as (...a: unknown[]) => unknown)(...args);
    });

    const ok = await repo["flushBatch"](batch);

    expect(ok).toBe(false);
    expect(repo["buffer"].retryBuffer).toHaveLength(1);
    expect(repo["buffer"].retryBuffer[0]!.message.retryCount).toBe(1);
    expect(webSocketGateway.emitViewerStats).not.toHaveBeenCalled();
    expect(webSocketGateway.emitViewerStatsBatch).not.toHaveBeenCalled();
  });

  it("saveMessage drops messages from unknown viewers instead of buffering them", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockImplementation((key: string) =>
      key.startsWith("lookup:viewer") ? "__NULL__" : null
    );

    await repo.saveMessage("demo", {
      twitchUserId: "tu-1",
      username: "user",
      displayName: "User",
      messageText: "hi",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });

    expect(prisma.viewer.upsert).not.toHaveBeenCalled();
    expect(prisma.channel.findFirst).not.toHaveBeenCalled();
    expect(repo["buffer"].messageBuffer).toHaveLength(0);
  });

  it("saveMessage buffers message when viewer lookup fails, without writing sentinel", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    (prisma.viewer.findMany as jest.Mock).mockRejectedValueOnce(new Error("permission denied"));

    const savePromise = repo.saveMessage("demo", {
      twitchUserId: "tu-unknown",
      username: "user",
      displayName: "User",
      messageText: "hi",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });
    await jest.advanceTimersByTimeAsync(100);
    await savePromise;

    expect(repo["buffer"].messageBuffer).toHaveLength(1);
    expect(repo["buffer"].messageBuffer[0]!.viewerId).toBeNull();
    // 舊斷言寫死 3 參數/TTL 30，實作已改 4 參數，恆真測不到回歸；
    // 改查所有呼叫不得有該 key 的 sentinel（不論 TTL 與選項）
    expect(
      (cacheManager.set as jest.Mock).mock.calls.some(
        (c: unknown[]) => c[0] === "lookup:viewer:tu-unknown" && c[1] === "__NULL__"
      )
    ).toBe(false);
  });

  it("flushBatch drops messages from unknown viewers instead of creating them", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");
    (prisma.viewer.findMany as jest.Mock).mockResolvedValueOnce([]);

    const ok = await repo["flushBatch"]([
      {
        viewerId: null,
        twitchUserId: "tu-new",
        displayName: "User",
        channelId: "c1",
        messageText: "hi",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ]);

    expect(ok).toBe(true);
    expect(prisma.viewer.upsert).not.toHaveBeenCalled();
    expect(txQueryRaw).not.toHaveBeenCalled();
    // flush 解析也不能把 collectChatMessages=false 的人解析出來
    expect(prisma.viewer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          NOT: { privacyConsent: { is: { collectChatMessages: false } } },
        }),
      })
    );
    expect(logger.debug).toHaveBeenCalledWith(
      "ViewerMessage",
      "最近 30 秒內略過了 1 筆未授權或陌生 Viewer 的訊息"
    );
  });

  it("treats viewer without consentedAt as skip in cached lookup", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    (prisma.viewer.findMany as jest.Mock).mockResolvedValueOnce([
      { id: "viewer-no-consent", twitchUserId: "tu-no-consent", consentedAt: null },
    ]);

    const lookupPromise = repo["lookup"].getCachedViewerId("tu-no-consent");
    await jest.advanceTimersByTimeAsync(100);
    const lookup = await lookupPromise;

    expect(lookup).toEqual({ kind: "skip" });
    // viewer sentinel 10 分鐘且只寫本機快取
    expect(cacheManager.set).toHaveBeenCalledWith("lookup:viewer:tu-no-consent", "__NULL__", 600, {
      localOnly: true,
    });
  });

  // 查詢期間失效（epoch 改變）不寫 sentinel
  it("does not write sentinel when lookup cache invalidated during DB query", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    (cacheManager.getKeyEpoch as jest.Mock).mockReturnValueOnce(0).mockReturnValueOnce(1);
    (prisma.viewer.findMany as jest.Mock).mockResolvedValueOnce([
      { id: "v1", twitchUserId: "tu-epoch", consentedAt: null },
    ]);

    const lookupPromise = repo["lookup"].getCachedViewerId("tu-epoch");
    await jest.advanceTimersByTimeAsync(100);
    const lookup = await lookupPromise;

    expect(lookup).toEqual({ kind: "unknown" });
    expect(cacheManager.set).not.toHaveBeenCalledWith(
      "lookup:viewer:tu-epoch",
      "__NULL__",
      expect.anything(),
      expect.anything()
    );
  });

  // resolveViewerIds 查詢期間失效（epoch 改變）不寫 LONG TTL 快取
  it("does not cache resolved viewerId when invalidated during findMany", async () => {
    (cacheManager.getKeyEpoch as jest.Mock).mockReturnValueOnce(0).mockReturnValueOnce(1);
    (prisma.viewer.findMany as jest.Mock).mockResolvedValueOnce([
      { id: "v-pr", twitchUserId: "tu-pr" },
    ]);
    const resolved = await resolveViewerIds(
      fake([{ viewerId: null, twitchUserId: "tu-pr" }]),
      () => undefined
    );
    expect(resolved).toHaveLength(1);
    expect(cacheManager.set).not.toHaveBeenCalledWith(
      "lookup:viewer:tu-pr",
      "v-pr",
      expect.anything(),
      expect.anything()
    );
  });

  it("flushBatch drops messages from existing but unconsented viewers", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");
    (prisma.viewer.findMany as jest.Mock).mockResolvedValueOnce([]);

    const ok = await repo["flushBatch"]([
      {
        viewerId: null,
        twitchUserId: "tu-unconsented",
        displayName: "User",
        channelId: "c1",
        messageText: "hi",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ]);

    expect(ok).toBe(true);
    expect(txQueryRaw).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      "ViewerMessage",
      "最近 30 秒內略過了 1 筆未授權或陌生 Viewer 的訊息"
    );
  });

  it("flushBatch filters out paused/anonymized viewers at flush time (#8)", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");
    // 每則訊息都已帶 viewerId（saveMessage 時就寫入）：resolveViewerIds 不會
    // 再查 DB；資格檢查改在 tx 內以 FOR SHARE 鎖 viewer 列。五道條件的完整
    // 語意由 viewer-message-flush.pg.test.ts 在真 DB 驗。

    const ok = await repo["flushBatch"]([
      {
        viewerId: "viewer-ok",
        channelId: "c1",
        messageText: "hello",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
      {
        viewerId: "viewer-paused",
        channelId: "c1",
        messageText: "should be dropped",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
      {
        viewerId: "viewer-anonymized",
        channelId: "c1",
        messageText: "should be dropped too",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ]);

    expect(ok).toBe(true);
    expect(prisma.viewer.findMany).not.toHaveBeenCalled();
    // 資格檢查 SQL 含 FOR SHARE（與刪除 tx 的 UPDATE viewers 互斥）。
    const txSql = JSON.stringify((txQueryRaw as jest.Mock).mock.calls);
    expect(txSql).toContain("FOR SHARE");
    // 只有合格 viewer 的訊息被寫入。資格查詢本身必須把整批 viewer id（含
    // 不合格者）放進 IN 清單，所以只檢查 INSERT 那一個呼叫。
    const insertCalls = (txQueryRaw as jest.Mock).mock.calls
      .map((call) => JSON.stringify(call))
      .filter((sql) => sql.includes("INSERT INTO viewer_channel_messages"));
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]).toContain("viewer-ok");
    expect(insertCalls[0]).not.toContain("viewer-paused");
    expect(insertCalls[0]).not.toContain("viewer-anonymized");
  });

  it("flushBatch does not write messages for viewers who opted out of collectChatMessages (H1)", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");
    // 模擬該 viewer 的 collectChatMessages = false：資格查詢回空。
    const defaultImpl = (txQueryRaw as jest.Mock).getMockImplementation();
    (txQueryRaw as jest.Mock).mockImplementationOnce(async (...args: unknown[]) => {
      if (JSON.stringify(args).includes("FROM viewers")) {
        return [];
      }
      return (defaultImpl as (...a: unknown[]) => unknown)(...args);
    });

    const ok = await repo["flushBatch"]([
      {
        viewerId: "v-nochat",
        channelId: "c1",
        messageText: "opted out",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ]);

    expect(ok).toBe(true);
    const txSql = JSON.stringify((txQueryRaw as jest.Mock).mock.calls);
    // 資格檢查必須有 collectChatMessages 過濾
    expect(txSql).toContain("viewer_privacy_consents");
    expect(txSql).toContain("collectChatMessages");
    // 沒有任何訊息被寫入
    expect(txSql).not.toContain("INSERT INTO viewer_channel_messages");
    expect(webSocketGateway.emitViewerStats).not.toHaveBeenCalled();
  });

  it("saveMessage skips message on cached channel sentinel without rewriting it (VE)", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockImplementation((key: string) =>
      key.startsWith("lookup:channel") ? "__NULL__" : null
    );

    await repo.saveMessage("missing_channel", {
      twitchUserId: "tu-2",
      username: "user",
      displayName: "User",
      messageText: "hi",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });

    // 同上，舊 3 參數斷言恆真；改查不得重寫該 key 的 sentinel
    expect(
      (cacheManager.set as jest.Mock).mock.calls.some(
        (c: unknown[]) => c[0] === "lookup:channel:missing_channel" && c[1] === "__NULL__"
      )
    ).toBe(false);
    expect(repo["buffer"].messageBuffer).toHaveLength(0);
    // sentinel WARN 改節流版，channelName 經 error 參數帶出
    expect(logger.warn).toHaveBeenCalledWith(
      "ViewerMessage",
      "略過訊息：找不到對應的頻道（saveMessage sentinel）",
      "channelName=missing_channel"
    );
  });

  it("saveMessage enqueues normalized payload with json fields and bits", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);

    const savePromise = repo.saveMessage("demo", {
      twitchUserId: "tu-3",
      username: "user",
      displayName: "User",
      messageText: "cheer100",
      messageType: "CHEER" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      badges: { subscriber: "1" },
      emotes: ["Kappa"],
      bits: 100,
    });
    await jest.advanceTimersByTimeAsync(100);
    await savePromise;

    expect(repo["buffer"].messageBuffer).toHaveLength(1);
    const queued = repo["buffer"].messageBuffer[0]!;
    expect(queued.viewerId).toBe("viewer-1");
    expect(queued.channelId).toBeNull();
    expect(queued.channelName).toBe("demo");
    // 原文/徽章/表情不落地，emoteCount 仍計數；
    // buffer 不再攜帶 badges/emotesUsed 死欄位
    expect(queued.messageText).toBe("");
    expect(queued).not.toHaveProperty("badges");
    expect(queued).not.toHaveProperty("emotesUsed");
    expect(queued.bitsAmount).toBe(100);
    expect(queued.emoteCount).toBe(1);
  });

  it("saveMessage logs error when lookup throws non-retryable error", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    (prisma.viewer.findMany as jest.Mock).mockRejectedValueOnce(new Error("permission denied"));

    const savePromise = repo.saveMessage("demo", {
      twitchUserId: "tu-4",
      username: "user",
      displayName: "User",
      messageText: "hi",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });
    await jest.advanceTimersByTimeAsync(100);
    await savePromise;

    // 節流 warn（可能被前一測試的節流窗抑制），不記 twitchUserId 明文
    const allLogArgs = [
      ...(logger.warn as jest.Mock).mock.calls,
      ...(logger.error as jest.Mock).mock.calls,
    ]
      .flat()
      .map(String)
      .join(" ");
    expect(allLogArgs).not.toContain("tu-4");
  });

  it("flushBatch drops over-retried messages", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");
    const batch = [
      {
        viewerId: "vd",
        channelId: "cd",
        messageText: "drop",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 3,
      },
    ];
    // INSERT 已移進 tx；只讓 INSERT 失敗（資格檢查走預設 mock）。
    const defaultTxQueryRaw = (txQueryRaw as jest.Mock).getMockImplementation();
    (txQueryRaw as jest.Mock).mockImplementation(async (...args: unknown[]) => {
      if (JSON.stringify(args).includes("INSERT INTO viewer_channel_messages")) {
        throw new Error("insert failed");
      }
      return (defaultTxQueryRaw as (...a: unknown[]) => unknown)(...args);
    });

    const ok = await repo["flushBatch"](batch);

    expect(ok).toBe(false);
    expect(repo["buffer"].retryBuffer).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      "ViewerMessage",
      "1 筆訊息在重試 3 次後仍失敗，已放棄寫入"
    );
  });

  it("flushBuffers marks flushRequested when already in progress", async () => {
    const repo = new ViewerMessageRepository();
    repo["buffer"].flushInProgress = true;

    await repo["buffer"].flushBuffers();

    expect(repo["buffer"].flushRequested).toBe(true);
  });

  it("flushBatch returns true for empty batch", async () => {
    const repo = new ViewerMessageRepository();
    const ok = await repo["flushBatch"]([]);
    expect(ok).toBe(true);
  });

  it("scheduleFlush creates only one timer", async () => {
    const repo = new ViewerMessageRepository();

    repo["buffer"].scheduleFlush();
    const firstTimer = repo["buffer"].flushTimer;
    repo["buffer"].scheduleFlush();

    expect(repo["buffer"].flushTimer).toBe(firstTimer);
    await repo["buffer"].flushBuffers();
  });

  it("retries transient viewer lookup errors and succeeds", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    (prisma.viewer.findMany as jest.Mock)
      .mockRejectedValueOnce(
        Object.assign(new Error("Can't reach database server"), { code: "P1001" })
      )
      .mockResolvedValueOnce([
        {
          id: "viewer-retry",
          twitchUserId: "tu-retry",
          consentedAt: new Date("2026-02-01T00:00:00.000Z"),
          consentVersion: 2,
          privacyConsent: null,
        },
      ]);

    const promise = repo["lookup"].getCachedViewerId("tu-retry");
    await jest.advanceTimersByTimeAsync(5000);
    const lookup = await promise;

    expect(lookup).toEqual({ kind: "found", viewerId: "viewer-retry" });
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(2);
  });

  // 持續失敗只打 2 次（maxRetries=1），
  // 且不出現 db-retry 內建 warn（silent）
  it("persistent DB failure calls findMany exactly twice, no DB Retry warn (IL)", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    (prisma.viewer.findMany as jest.Mock).mockRejectedValue(
      Object.assign(new Error("Can't reach database server"), { code: "P1001" })
    );
    (logger.warn as jest.Mock).mockClear();

    const promise = repo["lookup"].getCachedViewerId("tu-down");
    await jest.advanceTimersByTimeAsync(5000);
    await expect(promise).resolves.toEqual({ kind: "unknown" });

    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(2);
    // 持續查詢失敗不得寫 sentinel，否則該觀眾留言被靜默丟棄 10 分鐘
    expect(
      (cacheManager.set as jest.Mock).mock.calls.some(
        (c: unknown[]) => c[0] === "lookup:viewer:tu-down" && c[1] === "__NULL__"
      )
    ).toBe(false);
    const warnCategories = (logger.warn as jest.Mock).mock.calls.map((c) => c[0]);
    expect(warnCategories).not.toContain("DB Retry");
  });

  it("returns cached viewer and channel ids without hitting DB", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockImplementation((key: string) => {
      if (key.startsWith("lookup:viewer")) return "viewer-cached";
      if (key.startsWith("lookup:channel")) return "channel-cached";
      return null;
    });

    await repo.saveMessage("demo", {
      twitchUserId: "tu-cache",
      username: "user",
      displayName: "User",
      messageText: "hi",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });

    expect(prisma.viewer.findMany).not.toHaveBeenCalled();
    expect(prisma.channel.findFirst).not.toHaveBeenCalled();
    expect(repo["buffer"].messageBuffer).toHaveLength(1);
    expect(repo["buffer"].messageBuffer[0]!.viewerId).toBe("viewer-cached");
    expect(repo["buffer"].messageBuffer[0]!.channelId).toBe("channel-cached");
  });

  it("returns null from channel cache sentinel", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockImplementation((key: string) => {
      if (key.startsWith("lookup:viewer")) return "viewer-ok";
      if (key.startsWith("lookup:channel")) return "__NULL__";
      return null;
    });

    await repo.saveMessage("demo", {
      twitchUserId: "tu-null-channel",
      username: "user",
      displayName: "User",
      messageText: "hi",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });

    expect(prisma.channel.findFirst).not.toHaveBeenCalled();
    expect(prisma.channel.findMany).not.toHaveBeenCalled();
    expect(repo["buffer"].messageBuffer).toHaveLength(0);
  });

  it("saveMessage defers unknown channel resolution until batch flush", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockImplementation((key: string) =>
      key.startsWith("lookup:viewer") ? "viewer-1" : null
    );

    await repo.saveMessage("demo", {
      twitchUserId: "tu-channel-later",
      username: "user",
      displayName: "User",
      messageText: "hi",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });

    expect(prisma.channel.findFirst).not.toHaveBeenCalled();
    expect(repo["buffer"].messageBuffer).toHaveLength(1);
    expect(repo["buffer"].messageBuffer[0]!.channelId).toBeNull();
    expect(repo["buffer"].messageBuffer[0]!.channelName).toBe("demo");
  });

  it("flushBatch resolves missing channels in batch before inserting messages", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([
      { id: "channel-new", channelName: "demo" },
    ]);

    await repo["flushBatch"]([
      {
        viewerId: "viewer-1",
        channelId: null,
        channelName: "demo",
        messageText: "hi",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ]);

    expect(prisma.channel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { channelName: { in: ["demo"] } },
      })
    );
    expect(txQueryRaw).toHaveBeenCalled();
  });

  it("logs saveMessage error when cached lookup throws", async () => {
    const repo = new ViewerMessageRepository();
    spyOnPrivate<ViewerLookupBatcher["getCachedViewerId"]>(
      repo["lookup"],
      "getCachedViewerId"
    ).mockRejectedValueOnce(new Error("lookup failed"));

    await repo.saveMessage("demo", {
      twitchUserId: "tu-enqueue",
      username: "raw",
      displayName: "Raw",
      messageText: "raw",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });

    expect(logger.error).toHaveBeenCalledWith("ViewerMessage", "儲存訊息失敗", expect.any(Error));
  });

  it("schedules flush when flushBatch fails mid-loop with remaining buffer", async () => {
    const repo = new ViewerMessageRepository();
    const msg = {
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    };

    repo["buffer"].messageBuffer = Array.from({ length: 60 }, () => ({ ...msg }));
    const flushBatchSpy = spyOnPrivate<ViewerMessageRepository["flushBatch"]>(
      repo,
      "flushBatch"
    ).mockResolvedValueOnce(false);

    await repo["buffer"].flushBuffers();

    expect(flushBatchSpy).toHaveBeenCalledTimes(1);
    expect(repo["buffer"].messageBuffer.length).toBe(10);
    expect(repo["buffer"].flushTimer).not.toBeNull();
  });

  it("requeues the whole batch when resolve fails before dedup exists (M6/L2)", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");
    const batch = [
      {
        viewerId: "v-resolve",
        channelId: null,
        channelName: "demo",
        messageText: "x",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ];

    // resolve 階段拋錯時 batch 已從 buffer 移除，舊寫法直接
    // 丟失；現在 catch 重排原始 batch（dedupedBatch 這時還沒產生）。
    (prisma.channel.findMany as jest.Mock).mockRejectedValueOnce(new Error("resolve failed"));

    const ok = await repo["flushBatch"](batch);

    expect(ok).toBe(false);
    expect(repo["buffer"].retryBuffer).toHaveLength(1);
    expect(repo["buffer"].retryBuffer[0]!.message.retryCount).toBe(1);
    expect(txQueryRaw).not.toHaveBeenCalled();
  });

  it("returns true without requeue when post-commit side effects fail (M6)", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");

    (cacheManager.invalidateTag as jest.Mock).mockRejectedValueOnce(new Error("redis down"));

    const ok = await repo["flushBatch"]([
      {
        viewerId: "v-side",
        channelId: "c-side",
        messageText: "x",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ]);

    // 資料已落地，commit 後的 invalidate 失敗
    // 不觸發重排；改 allSettled 計數 warn，不再走外層 error。
    expect(ok).toBe(true);
    expect(repo["buffer"].retryBuffer).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      "ViewerMessage",
      expect.stringContaining("快取失效失敗 1/1 位觀眾"),
      expect.any(Error)
    );
  });

  it("flushPendingMessages returns early when buffer is empty", async () => {
    const repo = new ViewerMessageRepository();
    const flushSpy = spyOnPrivate<MessageBuffer["flushBuffers"]>(repo["buffer"], "flushBuffers");

    await repo.flushPendingMessages();

    expect(flushSpy).not.toHaveBeenCalled();
  });

  it("flushPendingMessages calls flushBuffers when buffer has entries", async () => {
    const repo = new ViewerMessageRepository();
    repo["buffer"].messageBuffer.push({
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    });
    const flushSpy = spyOnPrivate<MessageBuffer["flushBuffers"]>(
      repo["buffer"],
      "flushBuffers"
    ).mockResolvedValue(undefined);

    await repo.flushPendingMessages();

    expect(flushSpy).toHaveBeenCalledTimes(1);
  });

  it("flushPendingMessages calls flushBuffers when only retryBuffer has entries (H4)", async () => {
    const repo = new ViewerMessageRepository();
    repo["buffer"].retryBuffer = [
      {
        message: {
          viewerId: "v",
          channelId: "c",
          messageText: "m",
          messageType: "CHAT" as const,
          timestamp: new Date("2026-02-26T10:00:00.000Z"),
          bitsAmount: null,
          emoteCount: 0,
          retryCount: 1,
        },
        readyAt: Date.now() + 10_000,
      },
    ];
    const flushSpy = spyOnPrivate<MessageBuffer["flushBuffers"]>(
      repo["buffer"],
      "flushBuffers"
    ).mockResolvedValue(undefined);

    await repo.flushPendingMessages();

    expect(flushSpy).toHaveBeenCalledTimes(1);
  });

  it("drainForShutdown force-promotes unready retry entries and drains them (H4)", async () => {
    const repo = new ViewerMessageRepository();
    repo["buffer"].retryBuffer = [
      {
        message: {
          viewerId: "v",
          channelId: "c",
          messageText: "m",
          messageType: "CHAT" as const,
          timestamp: new Date("2026-02-26T10:00:00.000Z"),
          bitsAmount: null,
          emoteCount: 0,
          retryCount: 1,
        },
        readyAt: Date.now() + 10_000,
      },
    ];
    spyOnPrivate<ViewerMessageRepository["flushBatch"]>(repo, "flushBatch").mockResolvedValue(true);

    const result = await repo.drainForShutdown(5000);

    expect(result).toEqual({ dropped: 0 });
    expect(repo["buffer"].messageBuffer).toHaveLength(0);
    expect(repo["buffer"].retryBuffer).toHaveLength(0);
    // 排水後不再重排 timer。
    expect(repo["shuttingDown"]).toBe(true);
    repo["buffer"].scheduleFlush();
    expect(repo["buffer"].flushTimer).toBeNull();
  });

  it("drainForShutdown waits for an in-flight flush before draining (H4)", async () => {
    const repo = new ViewerMessageRepository();
    repo["buffer"].messageBuffer.push({
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    });
    let resolveFlushBatch!: (value: boolean) => void;
    const flushBatchPromise = new Promise<boolean>((resolve) => {
      resolveFlushBatch = resolve;
    });
    spyOnPrivate<ViewerMessageRepository["flushBatch"]>(repo, "flushBatch").mockReturnValue(
      flushBatchPromise
    );

    void repo["buffer"].flushBuffers();
    const drainPromise = repo.drainForShutdown(5000);
    let drainDone = false;
    void drainPromise.then(() => {
      drainDone = true;
    });
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(drainDone).toBe(false);

    resolveFlushBatch(true);
    await expect(drainPromise).resolves.toEqual({ dropped: 0 });
  });

  it("drainForShutdown returns the dropped count when the deadline passes (H4)", async () => {
    const repo = new ViewerMessageRepository();
    repo["buffer"].messageBuffer.push({
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    });
    // Mirror the real failure contract of flushBatch (repository catch path): the failed batch
    // goes back into retryBuffer with retryCount + 1 and false is returned. A bare
    // mockResolvedValue(false) silently discards the batch that runFlushBuffers spliced out.
    spyOnPrivate<ViewerMessageRepository["flushBatch"]>(repo, "flushBatch").mockImplementation(
      async (batch) => {
        repo["buffer"].enqueueRetryMessages(
          batch.map((m) => ({
            ...m,
            retryCount: m.retryCount + 1,
          }))
        );
        return false;
      }
    );

    const drainPromise = repo.drainForShutdown(300);
    await jest.advanceTimersByTimeAsync(500);

    await expect(drainPromise).resolves.toEqual({ dropped: 1 });
    expect(repo["buffer"].messageBuffer).toHaveLength(0);
    expect(repo["buffer"].retryBuffer).toHaveLength(0);
  });

  it("drainForShutdown flushes pending watch-time targets (BA)", async () => {
    const repo = new ViewerMessageRepository();
    repo["watchTimeQueue"].pendingWatchTimeTargets.set("v:c:1", {
      viewerId: "v",
      channelId: "c",
      date: new Date("2026-02-26T00:00:00.000Z"),
    });

    const result = await repo.drainForShutdown(5000);

    expect(result).toEqual({ dropped: 0 });
    expect(updateViewerWatchTime).toHaveBeenCalledWith(
      "v",
      "c",
      new Date("2026-02-26T00:00:00.000Z"),
      { allowOverwrite: true }
    );
  });

  it("coalesces watch-time recalcs for the same target within the 60s window (BT)", async () => {
    const repo = new ViewerMessageRepository();
    const target = { viewerId: "v", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z") };

    repo["watchTimeQueue"].enqueueWatchTimeTargets([target]);
    await jest.advanceTimersByTimeAsync(20_000);
    repo["watchTimeQueue"].enqueueWatchTimeTargets([{ ...target }]);
    await jest.advanceTimersByTimeAsync(20_000);
    repo["watchTimeQueue"].enqueueWatchTimeTargets([{ ...target }]);
    expect(updateViewerWatchTime).not.toHaveBeenCalled();

    // timer 從第一次 enqueue 起算，不會被後續 enqueue 重設
    await jest.advanceTimersByTimeAsync(20_000);
    expect(updateViewerWatchTime).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(120_000);
    expect(updateViewerWatchTime).toHaveBeenCalledTimes(1);
  });

  // pending 佇列有上限，滿了丟最舊並節流 WARN；既有配對覆寫不佔名額
  it("caps pending watch-time targets and drops the oldest with a throttled warn (EM)", () => {
    const repo = new ViewerMessageRepository();
    const date = new Date("2026-02-26T00:00:00.000Z");
    const pending = repo["watchTimeQueue"].pendingWatchTimeTargets as Map<string, unknown>;
    const warn = logger.warn as jest.Mock;
    warn.mockClear();

    repo["watchTimeQueue"].enqueueWatchTimeTargets(
      Array.from({ length: WATCH_TIME_PENDING_MAX }, (_, i) => ({
        viewerId: `v${i}`,
        channelId: "c",
        date,
      }))
    );
    expect(pending.size).toBe(WATCH_TIME_PENDING_MAX);

    // 已在佇列的配對：不丟任何東西
    repo["watchTimeQueue"].enqueueWatchTimeTargets([{ viewerId: "v0", channelId: "c", date }]);
    expect(pending.size).toBe(WATCH_TIME_PENDING_MAX);
    expect(warn).not.toHaveBeenCalled();

    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "new1", channelId: "c", date },
      { viewerId: "new2", channelId: "c", date },
    ]);
    expect(pending.size).toBe(WATCH_TIME_PENDING_MAX);
    expect(pending.has(`v0:c:${date.getTime()}`)).toBe(false);
    expect(pending.has(`v1:c:${date.getTime()}`)).toBe(false);
    expect(pending.has(`new2:c:${date.getTime()}`)).toBe(true);
    // 兩次丟棄只 WARN 一次（節流）
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][1])).toContain(String(WATCH_TIME_PENDING_MAX));

    clearTimeout(repo["watchTimeQueue"].watchTimeFlushTimer ?? undefined);
    repo["watchTimeQueue"].watchTimeFlushTimer = null;
    pending.clear();
  });

  it("drainForShutdown flushes targets still waiting on the 60s timer without loss (BT)", async () => {
    const repo = new ViewerMessageRepository();
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "v", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z") },
    ]);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(updateViewerWatchTime).not.toHaveBeenCalled();

    const result = await repo.drainForShutdown(5000);

    expect(result).toEqual({ dropped: 0 });
    expect(updateViewerWatchTime).toHaveBeenCalledTimes(1);
    expect(repo["watchTimeQueue"].watchTimeFlushTimer).toBeNull();

    // timer 已清掉，不會在關機後再重算一次
    await jest.advanceTimersByTimeAsync(60_000);
    expect(updateViewerWatchTime).toHaveBeenCalledTimes(1);
  });

  // updateViewerWatchTime 吞錯回 false，failed 要真的算進去。
  // 待辦已落 DB，關機排水失敗的 target 留在
  // 表裡重啟補撈，不再計入 dropped（正常部署不該因此 exit 1）。
  it("drainForShutdown does not count failed recalcs as dropped (BU/WN)", async () => {
    const repo = new ViewerMessageRepository();
    (updateViewerWatchTime as jest.Mock).mockResolvedValueOnce(false);
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "v1", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z") },
      { viewerId: "v2", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z") },
    ]);

    const result = await repo.drainForShutdown(5000);

    expect(result).toEqual({ dropped: 0 });
    expect(updateViewerWatchTime).toHaveBeenCalledTimes(2);
  });

  // 重算拋錯時只記一筆「筆數 + errorCode」，不寫 viewer/channel 原文
  it("logs thrown watch-time recalcs as count + errorCode without viewer/channel ids (DJ G1)", async () => {
    const repo = new ViewerMessageRepository();
    (logger.error as jest.Mock).mockClear();
    const p2024 = Object.assign(new Error("Timed out (viewer-secret)"), { code: "P2024" });
    (updateViewerWatchTime as jest.Mock)
      .mockRejectedValueOnce(p2024)
      .mockRejectedValueOnce(p2024)
      .mockRejectedValueOnce(new Error("boom"));
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "viewer-secret-1", channelId: "chan-secret", date: new Date("2026-02-26") },
      { viewerId: "viewer-secret-2", channelId: "chan-secret", date: new Date("2026-02-26") },
      { viewerId: "viewer-secret-3", channelId: "chan-secret", date: new Date("2026-02-26") },
      { viewerId: "viewer-ok", channelId: "chan-secret", date: new Date("2026-02-26") },
    ]);

    const result = await repo.drainForShutdown(5000);

    // 失敗待辦留在 DB 重啟續跑，不計 dropped
    expect(result).toEqual({ dropped: 0 });
    const calls = (logger.error as jest.Mock).mock.calls.filter(([cat]) => cat === "ViewerMessage");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      "ViewerMessage",
      "Watch-time 重算失敗 3/4 筆（errorCode：P2024×2, unknown×1）",
    ]);
    expect(JSON.stringify(calls)).not.toMatch(/viewer-secret|chan-secret/);
    (updateViewerWatchTime as jest.Mock).mockReset();
    (updateViewerWatchTime as jest.Mock).mockResolvedValue(true);
  });

  // 重算超限放棄要彙總記錄（attempts/transient 分欄）
  it("logs abandoned watch-time recalcs when attempts exceed the limit (AET #75)", async () => {
    const repo = new ViewerMessageRepository();
    (logger.error as jest.Mock).mockClear();
    (updateViewerWatchTime as jest.Mock).mockResolvedValueOnce(false);
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      {
        viewerId: "v-abandon",
        channelId: "c",
        date: new Date("2026-02-26T00:00:00.000Z"),
        attempts: 3,
      },
    ]);

    await repo.drainForShutdown(5000);

    expect(logger.error).toHaveBeenCalledWith(
      "ViewerMessage",
      expect.stringContaining("Watch-time 重算放棄 1 筆（attempts 超限）")
    );
    (updateViewerWatchTime as jest.Mock).mockReset();
    (updateViewerWatchTime as jest.Mock).mockResolvedValue(true);
  });

  // buffer 空但 saveMessage 還在等 lookup 時，drain 不能先結束
  describe("drainForShutdown with in-flight saveMessage (BV)", () => {
    const chatMessage = {
      twitchUserId: "tu-inflight",
      username: "raw",
      displayName: "Raw",
      messageText: "late",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    };

    function deferLookup(repo: ViewerMessageRepository) {
      let resolveLookup!: (value: { kind: "found"; viewerId: string }) => void;
      spyOnPrivate<ViewerLookupBatcher["getCachedViewerId"]>(
        repo["lookup"],
        "getCachedViewerId"
      ).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveLookup = resolve;
        })
      );
      return () => resolveLookup({ kind: "found", viewerId: "v-inflight" });
    }

    it("waits for an in-flight save to enqueue and flushes it", async () => {
      const repo = new ViewerMessageRepository();
      const flushBatch = spyOnPrivate<ViewerMessageRepository["flushBatch"]>(
        repo,
        "flushBatch"
      ).mockResolvedValue(true);
      const resolveLookup = deferLookup(repo);

      const savePromise = repo.saveMessage("demo", chatMessage);
      const drainPromise = repo.drainForShutdown(5000);
      let drainDone = false;
      void drainPromise.then(() => {
        drainDone = true;
      });

      await jest.advanceTimersByTimeAsync(250);
      expect(drainDone).toBe(false);

      resolveLookup();
      await savePromise;
      await jest.advanceTimersByTimeAsync(200);

      await expect(drainPromise).resolves.toEqual({ dropped: 0 });
      expect(flushBatch).toHaveBeenCalledWith([
        expect.objectContaining({ messageText: "", viewerId: "v-inflight" }),
      ]);
      expect(repo["buffer"].messageBuffer).toHaveLength(0);
    });

    it("counts saves still in flight at the deadline as dropped and discards them on arrival", async () => {
      const repo = new ViewerMessageRepository();
      const flushBatch = spyOnPrivate<ViewerMessageRepository["flushBatch"]>(
        repo,
        "flushBatch"
      ).mockResolvedValue(true);
      const resolveLookup = deferLookup(repo);

      const savePromise = repo.saveMessage("demo", chatMessage);
      const drainPromise = repo.drainForShutdown(300);
      await jest.advanceTimersByTimeAsync(500);

      await expect(drainPromise).resolves.toEqual({ dropped: 1 });

      resolveLookup();
      await savePromise;

      expect(repo["buffer"].messageBuffer).toHaveLength(0);
      expect(flushBatch).not.toHaveBeenCalled();
      expect(repo["buffer"].lateDropAfterDrainCount).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "ViewerMessage",
        expect.stringContaining("關機排水結束後才到達的訊息已丟棄")
      );
      expect(repo["saveInFlightCount"]).toBe(0);
    });
  });

  // drain 開始時 watch-time 重算已在進行中，drain 必須等它
  // 跑完（watchTimeFlushPromise），不能只看 pending 是否為空。
  it("drainForShutdown waits for in-flight watch-time recalculation (ADM)", async () => {
    const repo = new ViewerMessageRepository();
    let resolveUpdate!: (ok: boolean) => void;
    (updateViewerWatchTime as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveUpdate = resolve;
        })
    );
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "v1", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z") },
    ]);
    const flushPromise = repo["watchTimeQueue"].flushPendingWatchTimeTargets() as Promise<number>;
    await jest.advanceTimersByTimeAsync(0);
    expect(updateViewerWatchTime).toHaveBeenCalledTimes(1);
    expect(repo["watchTimeQueue"].pendingWatchTimeTargets.size).toBe(0);

    let drainSettled = false;
    const drainPromise = repo.drainForShutdown(60_000).then((result) => {
      drainSettled = true;
      return result;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(drainSettled).toBe(false);

    resolveUpdate(true);
    await expect(drainPromise).resolves.toEqual({ dropped: 0 });
    await expect(flushPromise).resolves.toBe(0);
    expect(updateViewerWatchTime).toHaveBeenCalledTimes(1);
    (updateViewerWatchTime as jest.Mock).mockReset();
    (updateViewerWatchTime as jest.Mock).mockResolvedValue(true);
  });

  // 暫時性 DB 錯誤放回 pending 不消耗 attempts，改記 transientAttempts
  it("requeues transient watch-time failures without consuming attempts (VB)", async () => {
    const repo = new ViewerMessageRepository();
    const transient = Object.assign(new Error("can't reach database server"), { code: "P1001" });
    (updateViewerWatchTime as jest.Mock).mockRejectedValueOnce(transient);
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "v1", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z"), attempts: 3 },
    ]);

    await repo["watchTimeQueue"].flushPendingWatchTimeTargets();

    const pending = Array.from(repo["watchTimeQueue"].pendingWatchTimeTargets.values());
    expect(pending).toHaveLength(1);
    expect(pending[0]).toEqual(
      expect.objectContaining({ viewerId: "v1", attempts: 3, transientAttempts: 1 })
    );
    (updateViewerWatchTime as jest.Mock).mockReset();
    (updateViewerWatchTime as jest.Mock).mockResolvedValue(true);
  });

  // 每輪 flush 先補撈 DB 待辦（崩潰遺留），
  // 已在記憶體的跳過；補撈查詢限 createdAt 超過 debounce 且 7 天內。
  it("refills persisted watch-time targets from DB before flushing (WN)", async () => {
    const repo = new ViewerMessageRepository();
    const date = new Date("2026-02-26T00:00:00.000Z");
    repo["watchTimeQueue"].enqueueWatchTimeTargets([{ viewerId: "v1", channelId: "c", date }]);
    (prisma.$queryRaw as jest.Mock).mockImplementation(async (...args: unknown[]) => {
      const sqlText = JSON.stringify(args);
      if (sqlText.includes("watch_time_recalc_queue")) {
        return [
          { viewerId: "v1", channelId: "c", date: "2026-02-26" },
          { viewerId: "v2", channelId: "c", date: "2026-02-25" },
        ];
      }
      return [];
    });

    await repo["watchTimeQueue"].flushPendingWatchTimeTargets();

    expect(updateViewerWatchTime).toHaveBeenCalledTimes(2);
    expect(updateViewerWatchTime).toHaveBeenCalledWith(
      "v2",
      "c",
      new Date("2026-02-25T00:00:00.000Z"),
      { allowOverwrite: true }
    );
    const refillSql = (prisma.$queryRaw as jest.Mock).mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .find((text: string) => text.includes("watch_time_recalc_queue"));
    expect(refillSql).toContain("createdAt");
    expect(refillSql).toContain("ORDER BY");
  });

  // 補撈失敗不擋記憶體 target，下一輪再撈（timer 重排）
  it("keeps flushing memory targets when refill fails and reschedules (WN)", async () => {
    const repo = new ViewerMessageRepository();
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "v1", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z") },
    ]);
    (prisma.$queryRaw as jest.Mock).mockRejectedValueOnce(new Error("db down"));

    await repo["watchTimeQueue"].flushPendingWatchTimeTargets();

    expect(updateViewerWatchTime).toHaveBeenCalledTimes(1);
    expect(repo["watchTimeQueue"].watchTimeRefillNeeded).toBe(true);
    expect(repo["watchTimeQueue"].watchTimeFlushTimer).not.toBeNull();
    clearTimeout(repo["watchTimeQueue"].watchTimeFlushTimer ?? undefined);
    repo["watchTimeQueue"].watchTimeFlushTimer = null;
  });

  // resume 只排 timer，timer 到期補撈並重算遺留待辦
  it("resumePersistedWatchTimeTargets schedules refill on the debounce timer (WN)", async () => {
    const repo = new ViewerMessageRepository();
    (prisma.$queryRaw as jest.Mock).mockImplementation(async (...args: unknown[]) => {
      const sqlText = JSON.stringify(args);
      if (sqlText.includes("watch_time_recalc_queue")) {
        return [{ viewerId: "v9", channelId: "c", date: "2026-02-26" }];
      }
      return [];
    });

    repo.resumePersistedWatchTimeTargets();
    expect(updateViewerWatchTime).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(60_000);
    expect(updateViewerWatchTime).toHaveBeenCalledWith(
      "v9",
      "c",
      new Date("2026-02-26T00:00:00.000Z"),
      { allowOverwrite: true }
    );
  });

  // attempts 超限放棄時刪 DB 待辦，補撈才不會無限重排毒性 target
  it("deletes persisted target after attempts exhausted (WN)", async () => {
    const repo = new ViewerMessageRepository();
    (updateViewerWatchTime as jest.Mock).mockResolvedValueOnce(false);
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "v1", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z"), attempts: 3 },
    ]);

    await repo["watchTimeQueue"].flushPendingWatchTimeTargets();
    // deletePersistedWatchTimeTarget 是 fire-and-forget，等 microtask
    await Promise.resolve();
    await Promise.resolve();

    const deleteSql = (prisma.$executeRaw as jest.Mock).mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .find((text: string) => text.includes("DELETE FROM watch_time_recalc_queue"));
    expect(deleteSql).toBeDefined();
    expect(repo["watchTimeQueue"].pendingWatchTimeTargets.size).toBe(0);
  });

  // transient 超限不刪 DB 待辦（會少算時數），改 UPDATE 延後補撈
  it("defers persisted target after transient attempts exhausted (AEZ)", async () => {
    const repo = new ViewerMessageRepository();
    const transient = Object.assign(new Error("can't reach database server"), { code: "P1001" });
    (updateViewerWatchTime as jest.Mock).mockRejectedValueOnce(transient);
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      {
        viewerId: "v1",
        channelId: "c",
        date: new Date("2026-02-26T00:00:00.000Z"),
        transientAttempts: 5,
      },
    ]);

    await repo["watchTimeQueue"].flushPendingWatchTimeTargets();
    await Promise.resolve();
    await Promise.resolve();

    const sqlTexts = (prisma.$executeRaw as jest.Mock).mock.calls.map((args: unknown[]) =>
      JSON.stringify(args)
    );
    expect(sqlTexts.some((t: string) => t.includes("UPDATE watch_time_recalc_queue"))).toBe(true);
    expect(sqlTexts.some((t: string) => t.includes("DELETE FROM watch_time_recalc_queue"))).toBe(
      false
    );
    expect(repo["watchTimeQueue"].pendingWatchTimeTargets.size).toBe(0);
    (updateViewerWatchTime as jest.Mock).mockReset();
    (updateViewerWatchTime as jest.Mock).mockResolvedValue(true);
  });

  it("invalidates the viewer cache tag only after a successful recalc (BU)", async () => {
    const repo = new ViewerMessageRepository();
    (updateViewerWatchTime as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    repo["watchTimeQueue"].enqueueWatchTimeTargets([
      { viewerId: "ok", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z") },
      { viewerId: "bad", channelId: "c", date: new Date("2026-02-26T00:00:00.000Z") },
    ]);

    await repo["watchTimeQueue"].flushPendingWatchTimeTargets();

    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("viewer:ok");
    expect(cacheManager.invalidateTag).not.toHaveBeenCalledWith("viewer:bad");
  });

  it("recalculates watch-time targets with bounded concurrency (BU)", async () => {
    const repo = new ViewerMessageRepository();
    let active = 0;
    let maxActive = 0;
    const resolvers: Array<() => void> = [];
    (updateViewerWatchTime as jest.Mock).mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      active -= 1;
      return true;
    });
    repo["watchTimeQueue"].enqueueWatchTimeTargets(
      Array.from({ length: 10 }, (_, i) => ({
        viewerId: `v${i}`,
        channelId: "c",
        date: new Date("2026-02-26T00:00:00.000Z"),
      }))
    );

    const flush = repo["watchTimeQueue"].flushPendingWatchTimeTargets() as Promise<number>;
    // flush 先 await 補撈查詢才 claim，多等幾個 microtask
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(active).toBe(4);
    expect(repo["watchTimeQueue"].watchTimeInFlightCount).toBe(10);

    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await jest.advanceTimersByTimeAsync(0);
    }

    await expect(flush).resolves.toBe(0);
    expect(maxActive).toBe(4);
    expect(updateViewerWatchTime).toHaveBeenCalledTimes(10);
    expect(repo["watchTimeQueue"].watchTimeInFlightCount).toBe(0);
    (updateViewerWatchTime as jest.Mock).mockReset();
    (updateViewerWatchTime as jest.Mock).mockResolvedValue(true);
  });

  // 指紋是 HMAC，不是裸 sha256，
  // 且與 APP_JWT_SECRET 綁定（換 secret 指紋就不同）
  it("message fingerprint is HMAC bound to APP_JWT_SECRET (HD)", () => {
    const message = {
      viewerId: "v1",
      channelId: "c1",
      messageType: "CHAT" as const,
      messageText: "hello",
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
      bitsAmount: 0,
    };
    const material = "v1|c1|CHAT|hello|2026-01-01T00:00:00.000Z|0";
    const bare = createHash("sha256").update(material).digest("hex");
    const original = process.env.APP_JWT_SECRET;
    try {
      process.env.APP_JWT_SECRET = "secret-a";
      const fpA = buildMessageFingerprint(fake(message));
      process.env.APP_JWT_SECRET = "secret-b";
      const fpB = buildMessageFingerprint(fake(message));
      expect(fpA).not.toBe(bare);
      expect(fpA).not.toBe(fpB);
      expect(fpA).toMatch(/^h1:[0-9a-f]{64}$/);
    } finally {
      if (original === undefined) delete process.env.APP_JWT_SECRET;
      else process.env.APP_JWT_SECRET = original;
    }
  });

  it("fingerprint dedup map is capped and evicts oldest (BA)", () => {
    const repo = new ViewerMessageRepository();
    const now = Date.now();
    for (let i = 0; i < 50_000; i++) {
      repo["fingerprints"].recentMessageFingerprints.set(`fp-${i}`, now + 60_000);
    }
    repo["fingerprints"].markFingerprintPersisted("fp-new", now);
    expect(repo["fingerprints"].recentMessageFingerprints.size).toBe(50_000);
    expect(repo["fingerprints"].recentMessageFingerprints.has("fp-0")).toBe(false);
    expect(repo["fingerprints"].recentMessageFingerprints.has("fp-new")).toBe(true);
  });

  it("logs overflow drop warning only when warn interval elapsed", async () => {
    const repo = new ViewerMessageRepository();
    repo["buffer"].messageBuffer = fake(Array.from({ length: 3000 }, () => ({})));
    repo["lastOverflowWarnAt"] = Date.now() - 31_000;

    repo["logOverflowDrop"]();

    expect(logger.warn).toHaveBeenCalledWith(
      "ViewerMessage",
      expect.stringContaining("訊息緩衝區壓力過高")
    );

    jest.clearAllMocks();
    repo["lastOverflowWarnAt"] = Date.now();
    repo["logOverflowDrop"]();

    expect(logger.warn).not.toHaveBeenCalled();
    await repo.flushPendingMessages();
  });

  it("handles enqueue soft-threshold flush failure", async () => {
    const repo = new ViewerMessageRepository();
    repo["buffer"].messageBuffer = Array.from({ length: 2400 }, () => ({
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    }));
    spyOnPrivate<MessageBuffer["flushBuffers"]>(
      repo["buffer"],
      "flushBuffers"
    ).mockRejectedValueOnce(new Error("soft flush failed"));

    repo["buffer"].enqueueMessage({
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    });

    await Promise.resolve();

    expect(logger.error).toHaveBeenCalledWith(
      "ViewerMessage",
      "高壓狀態下刷新訊息緩衝區失敗",
      expect.any(Error)
    );
  });

  it("logs capacity flush failure when at max buffer", async () => {
    const repo = new ViewerMessageRepository();
    const msg = {
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    };
    repo["buffer"].messageBuffer = Array.from({ length: 3000 }, () => ({ ...msg }));
    repo["buffer"].flushInProgress = false;
    spyOnPrivate<MessageBuffer["flushBuffers"]>(repo["buffer"], "flushBuffers").mockRejectedValue(
      new Error("capacity flush failed")
    );

    repo["buffer"].enqueueMessage({ ...msg });
    await Promise.resolve();

    expect(repo["buffer"].messageBuffer.length).toBeLessThanOrEqual(3000);
    expect(logger.error).toHaveBeenCalledWith(
      "ViewerMessage",
      "訊息緩衝區滿載時刷新失敗",
      expect.any(Error)
    );
  });

  it("drops oldest message when full and flush is in progress", async () => {
    const repo = new ViewerMessageRepository();
    const msg = {
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    };
    repo["buffer"].messageBuffer = Array.from({ length: 3000 }, () => ({ ...msg }));
    repo["buffer"].flushInProgress = true;
    const overflowSpy = spyOnPrivate<ViewerMessageRepository["logOverflowDrop"]>(
      repo,
      "logOverflowDrop"
    );

    repo["buffer"].enqueueMessage({ ...msg });

    expect(overflowSpy).toHaveBeenCalled();
    expect(repo["buffer"].messageBuffer.length).toBe(3000);
  });

  it("logs flush failure when enqueue reaches batch size", async () => {
    const repo = new ViewerMessageRepository();
    const msg = {
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    };
    repo["buffer"].messageBuffer = Array.from({ length: 49 }, () => ({ ...msg }));
    spyOnPrivate<MessageBuffer["flushBuffers"]>(
      repo["buffer"],
      "flushBuffers"
    ).mockRejectedValueOnce(new Error("batch flush failed"));

    repo["buffer"].enqueueMessage({ ...msg });
    await Promise.resolve();

    expect(logger.error).toHaveBeenCalledWith(
      "ViewerMessage",
      "刷新訊息緩衝區失敗",
      expect.any(Error)
    );
  });

  it("logs scheduled timer flush failure", async () => {
    const repo = new ViewerMessageRepository();
    spyOnPrivate<MessageBuffer["flushBuffers"]>(
      repo["buffer"],
      "flushBuffers"
    ).mockRejectedValueOnce(new Error("timer flush failed"));

    repo["buffer"].scheduleFlush();
    await jest.advanceTimersByTimeAsync(5001);

    expect(logger.error).toHaveBeenCalledWith(
      "ViewerMessage",
      "刷新訊息緩衝區失敗",
      expect.any(Error)
    );
  });

  it("drops oldest retry entry when retry buffer is at capacity", async () => {
    const repo = new ViewerMessageRepository();
    const msg = {
      viewerId: "v",
      channelId: "c",
      messageText: "m",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 1,
    };
    repo["buffer"].retryBuffer = Array.from({ length: 3000 }, () => ({
      message: { ...msg },
      readyAt: 1,
    }));
    const overflowSpy = spyOnPrivate<ViewerMessageRepository["logOverflowDrop"]>(
      repo,
      "logOverflowDrop"
    );

    repo["buffer"].enqueueRetryMessages([{ ...msg }]);

    expect(repo["buffer"].retryBuffer.length).toBe(3000);
    expect(overflowSpy).toHaveBeenCalled();
  });

  it("keeps not-ready retry entries pending during promotion", async () => {
    const repo = new ViewerMessageRepository();
    const now = Date.now();
    repo["buffer"].retryBuffer = [
      {
        message: {
          viewerId: "v",
          channelId: "c",
          messageText: "m",
          messageType: "CHAT" as const,
          timestamp: new Date("2026-02-26T10:00:00.000Z"),
          bitsAmount: null,
          emoteCount: 0,
          retryCount: 1,
        },
        readyAt: now + 10_000,
      },
    ];

    repo["buffer"].promoteReadyRetryMessages();

    expect(repo["buffer"].retryBuffer).toHaveLength(1);
    expect(repo["buffer"].messageBuffer).toHaveLength(0);
  });

  // 聊天 flush 不再寫 lifetime first/lastWatchedAt（只計 watchSeconds>0 日）
  it("does not write lifetime first/lastWatchedAt from chat timestamps", async () => {
    const repo = new ViewerMessageRepository();
    const ts1 = new Date("2026-02-26T10:00:00.000Z");
    const ts2 = new Date("2026-02-26T10:05:00.000Z");

    await repo["flushBatch"]([
      {
        viewerId: "vt",
        channelId: "ct",
        messageText: "a",
        messageType: "CHAT" as const,
        timestamp: ts1,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
      {
        viewerId: "vt",
        channelId: "ct",
        messageText: "b",
        messageType: "CHAT" as const,
        timestamp: ts2,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ]);

    const lifetimeCall = txExecuteRaw.mock.calls
      .map(([query]) => query as { sql: string; values: unknown[] })
      .find((query) => query.sql.includes("INSERT INTO viewer_channel_lifetime_stats"));
    expect(lifetimeCall).toBeDefined();
    const sql = lifetimeCall!.sql;
    // insert 兩欄寫 NULL
    expect(sql).toMatch(/0,\s*0,\s*0,\s*NULL,\s*NULL,\s*src\."totalMessages"/);
    // conflict 不更新這兩欄
    const updateClause = sql.slice(sql.indexOf("DO UPDATE SET"));
    expect(updateClause).not.toContain("WatchedAt");
    // 聊天時間不再當參數送進 lifetime upsert
    expect(lifetimeCall!.values).not.toContainEqual(ts1);
    expect(lifetimeCall!.values).not.toContainEqual(ts2);
  });

  it("cleans up expired fingerprints (line 184)", () => {
    const repo = new ViewerMessageRepository();
    repo["fingerprints"].recentMessageFingerprints.set("expired", 10);
    repo["fingerprints"].recentMessageFingerprints.set("fresh", 999999);

    repo["fingerprints"].cleanupRecentFingerprints(100);

    expect(repo["fingerprints"].recentMessageFingerprints.has("expired")).toBe(false);
    expect(repo["fingerprints"].recentMessageFingerprints.has("fresh")).toBe(true);
  });

  it("saveMessage accepts already parsed messages without raw type-guard branch", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockImplementation((key: string) => {
      if (key.startsWith("lookup:viewer")) return "viewer-parsed";
      if (key.startsWith("lookup:channel")) return "channel-parsed";
      return null;
    });

    await repo.saveMessage("demo", {
      twitchUserId: "tu-parsed",
      username: "user",
      displayName: "User",
      messageText: "already parsed",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });

    expect(repo["buffer"].messageBuffer).toHaveLength(1);
    expect(repo["buffer"].messageBuffer[0]!.viewerId).toBe("viewer-parsed");
  });

  it("flushBatch tracks subscription, gift, raid, and cheer aggregates on the success path", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");

    // 舊測試測的是「aggregate tx 失敗 → lifetime 備援重試成功」，
    // 備援重試已刪除（另一條繞過資格檢查的寫入路徑）；改測成功路徑的聚合。
    const ok = await repo["flushBatch"]([
      {
        viewerId: "vf1",
        channelId: "cf1",
        messageText: "sub",
        messageType: "SUBSCRIPTION" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
        fingerprint: "k-sub",
      },
      {
        viewerId: "vf1",
        channelId: "cf1",
        messageText: "gift",
        messageType: "GIFT_SUBSCRIPTION" as const,
        timestamp: new Date("2026-02-26T10:01:00.000Z"),
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
        fingerprint: "k-gift",
      },
      {
        viewerId: "vf1",
        channelId: "cf1",
        messageText: "raid",
        messageType: "RAID" as const,
        timestamp: new Date("2026-02-26T10:02:00.000Z"),
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
        fingerprint: "k-raid",
      },
      {
        viewerId: "vf1",
        channelId: "cf1",
        messageText: "cheer",
        messageType: "CHEER" as const,
        timestamp: new Date("2026-02-26T10:03:00.000Z"),
        bitsAmount: 100,
        emoteCount: 0,
        retryCount: 0,
        fingerprint: "k-cheer",
      },
    ]);

    expect(ok).toBe(true);
    // 三個 upsert 都在同一個 tx 內（messageAgg + daily + lifetime），
    // 外加 1 個 viewer advisory lock 與 watch-time 重算待辦 INSERT，
    // 共 5 次。
    expect(txExecuteRaw).toHaveBeenCalledTimes(5);
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("viewer:vf1");
  });

  it("skips daily increments with non-positive messageCount", async () => {
    const repo = new ViewerMessageRepository();
    const ts = new Date("2026-02-26T10:00:00.000Z");
    const originalValues = Map.prototype.values;

    const valuesSpy = jest.spyOn(Map.prototype, "values").mockImplementation(function (
      this: Map<unknown, unknown>
    ) {
      const entries = Array.from(originalValues.call(this));
      if (
        entries.length > 0 &&
        typeof entries[0] === "object" &&
        entries[0] !== null &&
        "messageCount" in (entries[0] as Record<string, unknown>) &&
        "emoteCount" in (entries[0] as Record<string, unknown>)
      ) {
        return [
          ...entries,
          {
            viewerId: "skip-viewer",
            channelId: "skip-channel",
            date: ts,
            messageCount: 0,
            emoteCount: 0,
          },
        ][Symbol.iterator]();
      }
      return originalValues.call(this);
    });

    await repo["flushBatch"]([
      {
        viewerId: "v1",
        channelId: "c1",
        messageText: "a",
        messageType: "CHAT" as const,
        timestamp: ts,
        bitsAmount: null,
        emoteCount: 0,
        retryCount: 0,
      },
    ]);

    expect(cacheManager.invalidateTag).not.toHaveBeenCalledWith("viewer:skip-viewer");
    expect(webSocketGateway.emitViewerStats).not.toHaveBeenCalledWith(
      "skip-viewer",
      expect.anything()
    );

    valuesSpy.mockRestore();
  });

  // 清除標記擋緩衝舊訊息寫回；同頻道舊訊息丟棄、
  // 他頻道與清除後新訊息照常寫入。
  it("filters buffered messages at or before a channel clear marker", async () => {
    const clearedAt = new Date("2026-02-26T10:00:00.000Z");
    txQueryRaw.mockImplementation(async (...args: unknown[]) => {
      const sqlText = JSON.stringify(args);
      if (sqlText.includes("viewer_message_clear_markers")) {
        return [{ viewerId: "v1", channelId: "c1", clearedAt }];
      }
      if (sqlText.includes("FROM viewers")) {
        return collectBareWords(args).map((id) => ({ id }));
      }
      if (sqlText.includes("INSERT INTO viewer_channel_messages")) {
        return Array.from({ length: 10 }, (_, i) => ({ messageDedupKey: `k${i + 1}` }));
      }
      return [];
    });
    const repo = new ViewerMessageRepository();
    const mk = (channelId: string, messageText: string, timestamp: Date) => ({
      viewerId: "v1",
      channelId,
      messageText,
      messageType: "CHAT" as const,
      timestamp,
      bitsAmount: null,
      emoteCount: 0,
      retryCount: 0,
    });
    const ok = await repo["flushBatch"]([
      mk("c1", "old-cleared-msg", new Date(clearedAt.getTime() - 1000)),
      mk("c1", "new-after-clear-msg", new Date(clearedAt.getTime() + 11_000)), // 容差 10 秒外
      mk("c2", "other-channel-msg", new Date(clearedAt.getTime() - 1000)),
    ]);
    expect(ok).toBe(true);
    const insertCall = txQueryRaw.mock.calls.find((args: unknown[]) =>
      JSON.stringify(args).includes("INSERT INTO viewer_channel_messages")
    );
    const insertJson = JSON.stringify(insertCall);
    // INSERT 不再攜帶 messageText，以 channel+timestamp 驗證篩選結果
    expect(insertJson).not.toContain("old-cleared-msg");
    expect(insertJson).not.toContain("new-after-clear-msg");
    expect(insertJson).not.toContain("other-channel-msg");
    expect(insertJson).toContain('"c1","CHAT","2026-02-26T10:00:11.000Z"');
    expect(insertJson).toContain('"c2","CHAT","2026-02-26T09:59:59.000Z"');
    expect(insertJson).not.toContain('"c1","CHAT","2026-02-26T09:59:59.000Z"');
  });

  // 100ms 窗口內多位陌生聊天者合併成一次 findMany IN 查，
  // 同 id 重複留言共用同一條目；undefined id 直接 unknown 不毒化整批。
  it("micro-batches concurrent viewer lookups into one IN query (WH)", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    (prisma.viewer.findMany as jest.Mock).mockImplementationOnce(
      async (args: { where: { twitchUserId: { in: string[] } } }) =>
        args.where.twitchUserId.in
          .filter((id) => id !== "tu-stranger")
          .map((twitchUserId) => ({
            id: `v-${twitchUserId}`,
            twitchUserId,
            consentedAt: new Date("2026-02-01T00:00:00.000Z"),
            consentVersion: 2,
            privacyConsent: null,
          }))
    );

    const p1 = repo["lookup"].getCachedViewerId("tu-a");
    const p2 = repo["lookup"].getCachedViewerId("tu-b");
    const p3 = repo["lookup"].getCachedViewerId("tu-a");
    const p4 = repo["lookup"].getCachedViewerId("tu-stranger");
    const p5 = repo["lookup"].getCachedViewerId(fake(undefined));
    expect(prisma.viewer.findMany).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(100);

    await expect(p1).resolves.toEqual({ kind: "found", viewerId: "v-tu-a" });
    await expect(p2).resolves.toEqual({ kind: "found", viewerId: "v-tu-b" });
    await expect(p3).resolves.toEqual({ kind: "found", viewerId: "v-tu-a" });
    await expect(p4).resolves.toEqual({ kind: "skip" });
    await expect(p5).resolves.toEqual({ kind: "unknown" });
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.viewer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          twitchUserId: { in: ["tu-a", "tu-b", "tu-stranger"] },
          collectionPaused: false,
        }),
      })
    );
  });

  // 查詢進行中失效（同意）後才進來的同 id 留言不可併入舊
  // 快照——否則會把未同意結果寫成 10 分鐘 sentinel（舊 bug 微批次版）。
  it("does not merge lookups into an in-flight query after invalidation (WH)", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    let epoch = 0;
    (cacheManager.getKeyEpoch as jest.Mock).mockImplementation(() => epoch);
    let resolveFirst!: (rows: unknown[]) => void;
    let resolveSecond!: (rows: unknown[]) => void;
    (prisma.viewer.findMany as jest.Mock)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    const first = repo["lookup"].getCachedViewerId("tu-consent");
    await jest.advanceTimersByTimeAsync(100);
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(1);

    epoch = 1; // 使用者在查詢期間按下同意，lookup 快取失效
    const second = repo["lookup"].getCachedViewerId("tu-consent");
    await jest.advanceTimersByTimeAsync(100);
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(2);

    resolveFirst([{ id: "v1", twitchUserId: "tu-consent", consentedAt: null }]);
    resolveSecond([
      {
        id: "v1",
        twitchUserId: "tu-consent",
        consentedAt: new Date("2026-02-01T00:00:00.000Z"),
        consentVersion: 2,
        privacyConsent: null,
      },
    ]);

    await expect(first).resolves.toEqual({ kind: "unknown" });
    await expect(second).resolves.toEqual({ kind: "found", viewerId: "v1" });
    expect(
      (cacheManager.set as jest.Mock).mock.calls.some(
        (c: unknown[]) => c[0] === "lookup:viewer:tu-consent" && c[1] === "__NULL__"
      )
    ).toBe(false);
  });

  // 批次查詢卡死 10 秒逾時回 unknown、不寫 sentinel，
  // 下一則留言重新查詢（不黏在卡死的 promise 上）。
  it("times out a stuck lookup batch and re-queries on next message (WH)", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    (prisma.viewer.findMany as jest.Mock).mockImplementationOnce(
      () => new Promise(() => undefined)
    );

    const stuck = repo["lookup"].getCachedViewerId("tu-stuck");
    await jest.advanceTimersByTimeAsync(100);
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10_000);
    await expect(stuck).resolves.toEqual({ kind: "unknown" });
    expect(
      (cacheManager.set as jest.Mock).mock.calls.some(
        (c: unknown[]) => c[0] === "lookup:viewer:tu-stuck" && c[1] === "__NULL__"
      )
    ).toBe(false);

    const retry = repo["lookup"].getCachedViewerId("tu-stuck");
    await jest.advanceTimersByTimeAsync(100);
    await expect(retry).resolves.toEqual({ kind: "found", viewerId: "viewer-1" });
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(2);
  });

  // 在途批次上限 2——DB 變慢時第三批留在佇列累積，
  // 前批完成且窗口已滿才派送，不讓查詢打滿連線池。
  it("caps in-flight lookup batches at two (WH)", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    const resolvers: Array<(rows: unknown[]) => void> = [];
    (prisma.viewer.findMany as jest.Mock).mockImplementation(
      (args: { where: { twitchUserId: { in: string[] } } }) =>
        new Promise((resolve) => {
          resolvers.push(() =>
            resolve(
              args.where.twitchUserId.in.map((twitchUserId) => ({
                id: `v-${twitchUserId}`,
                twitchUserId,
                consentedAt: new Date("2026-02-01T00:00:00.000Z"),
                consentVersion: 2,
                privacyConsent: null,
              }))
            )
          );
        })
    );

    const pa = repo["lookup"].getCachedViewerId("tu-cap-a");
    await jest.advanceTimersByTimeAsync(100);
    const pb = repo["lookup"].getCachedViewerId("tu-cap-b");
    await jest.advanceTimersByTimeAsync(100);
    const pc = repo["lookup"].getCachedViewerId("tu-cap-c");
    await jest.advanceTimersByTimeAsync(100);
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(2);

    resolvers[0]!([]);
    await jest.advanceTimersByTimeAsync(0);
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(3);

    resolvers[1]!([]);
    resolvers[2]!([]);
    await expect(pa).resolves.toEqual({ kind: "found", viewerId: "v-tu-cap-a" });
    await expect(pb).resolves.toEqual({ kind: "found", viewerId: "v-tu-cap-b" });
    await expect(pc).resolves.toEqual({ kind: "found", viewerId: "v-tu-cap-c" });
  });

  // 關機排水立即派送佇列中的 lookup（不等 100ms 窗口），
  // 不 mock getCachedViewerId 的完整路徑 dropped 為 0。
  it("drainForShutdown dispatches queued lookups immediately (WH)", async () => {
    const repo = new ViewerMessageRepository();
    (cacheManager.get as jest.Mock).mockReturnValue(null);
    const flushBatch = spyOnPrivate<ViewerMessageRepository["flushBatch"]>(
      repo,
      "flushBatch"
    ).mockResolvedValue(true);

    const savePromise = repo.saveMessage("demo", {
      twitchUserId: "tu-drain",
      username: "user",
      displayName: "User",
      messageText: "hi",
      messageType: "CHAT" as const,
      timestamp: new Date("2026-02-26T10:00:00.000Z"),
      emotes: null,
      badges: null,
      bits: 0,
    });
    const drainPromise = repo.drainForShutdown(5000);
    // 未推進任何 timer，lookup 已派送
    expect(prisma.viewer.findMany).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(300);
    await savePromise;
    await expect(drainPromise).resolves.toEqual({ dropped: 0 });
    expect(flushBatch).toHaveBeenCalledWith([expect.objectContaining({ viewerId: "viewer-1" })]);
  });
});
