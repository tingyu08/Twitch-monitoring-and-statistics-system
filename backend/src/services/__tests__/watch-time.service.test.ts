jest.mock("../../db/prisma", () => ({
  prisma: {
    streamSession: {
      findMany: jest.fn(),
    },
    viewerChannelMessage: {
      findMany: jest.fn(),
    },
    $transaction: jest.fn(),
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

import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { updateViewerWatchTime, __watchTimeTestables } from "../watch-time.service";

// 第 2 輪審查 H2：實作改走 $transaction + raw upsert（WHERE source <> 'extension'）。
// 用一個 spy 記錄每次 upsert 的 watchSeconds/messageCount，讓既有的斷言形狀不變。
const upsertSpy = jest.fn();

function setupTxMock(eligible = true) {
  const txMock = {
    // 第 6 輪審查 GB：讀取搬進 tx，tx client 委派同一組 mock
    streamSession: prisma.streamSession,
    viewerChannelMessage: prisma.viewerChannelMessage,
    // UO：虛擬場次補償讀 channel live 狀態，預設非直播
    channel: { findUnique: jest.fn().mockResolvedValue(null) },
    viewerMessageClearMarker: { findFirst: jest.fn().mockResolvedValue(null) },
    viewerChannelDailyStat: { findFirst: jest.fn().mockResolvedValue(null) },
    $queryRaw: jest.fn().mockResolvedValue(eligible ? [{ id: "viewer-1" }] : []),
    $executeRaw: jest.fn(async (sql: { strings: string[]; values: unknown[] }) => {
      if (JSON.stringify(sql).includes("INSERT INTO viewer_channel_daily_stats")) {
        // VALUES 順序：viewerId, channelId, dayStart, watchSeconds, messageCount, source
        const values = (sql as { values: unknown[] }).values;
        upsertSpy({
          where: {
            viewerId_channelId_date: { viewerId: values[0], channelId: values[1] },
          },
          create: {
            viewerId: values[0],
            channelId: values[1],
            watchSeconds: values[3],
            messageCount: values[4],
          },
          update: { watchSeconds: values[3] },
        });
      }
      return 1;
    }),
  };
  (prisma.$transaction as jest.Mock).mockImplementation(
    async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
  );
  return txMock;
}

describe("watch-time.service updateViewerWatchTime", () => {
  const viewerId = "viewer-1";
  const channelId = "channel-1";
  const day = new Date("2026-02-26T10:00:00.000Z");

  beforeEach(() => {
    jest.clearAllMocks();
    upsertSpy.mockClear();
    setupTxMock();
  });

  // VB：暫時性 DB 錯誤往上拋（呼叫端不消耗次數上限），非暫時性回 false
  it("rethrows transient DB errors but returns false otherwise (VB)", async () => {
    const transient = Object.assign(new Error("can't reach database server"), { code: "P1001" });
    (prisma.$transaction as jest.Mock).mockRejectedValueOnce(transient);
    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true })
    ).rejects.toBe(transient);

    (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("boom"));
    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true })
    ).resolves.toBe(false);
  });

  it("returns early in single-writer mode without hitting DB", async () => {
    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: false })
    ).resolves.toBe(true);

    expect(prisma.streamSession.findMany).not.toHaveBeenCalled();
    expect(prisma.viewerChannelMessage.findMany).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("recalculates and upserts when allowOverwrite is true", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T10:00:00.000Z") },
      { timestamp: new Date("2026-02-26T10:10:00.000Z") },
    ]);
    (upsertSpy as jest.Mock).mockResolvedValue({});

    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true })
    ).resolves.toBe(true);

    expect(prisma.streamSession.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.viewerChannelMessage.findMany).toHaveBeenCalledTimes(1);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          viewerId_channelId_date: expect.objectContaining({
            viewerId,
            channelId,
          }),
        },
        create: expect.objectContaining({
          viewerId,
          channelId,
          messageCount: 2,
        }),
      })
    );
  });

  // SJ：SC 有清除標記時 upsert 走 GREATEST 保留既有時數
  it("uses GREATEST when a clear marker exists today (SJ)", async () => {
    const txMock = setupTxMock();
    txMock.viewerMessageClearMarker.findFirst.mockResolvedValue({ id: "marker-1" });
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T10:00:00.000Z") },
    ]);
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });
    const sqlText = (txMock.$executeRaw as jest.Mock).mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .join(" ");
    expect(sqlText).toContain("GREATEST");
  });

  // VE（#679）：下修同步分支原本 mock 恆回 null 從未執行。prevDaily 為
  // 非 extension 且新秒數較小時，lifetime 與摘要都要以 daily 總和重算；
  // 有清除標記時不得下修（GREATEST 保留）。
  it("syncs lifetime and summary down when recalculation lowers daily (VE)", async () => {
    const setupDownward = async (clearMarker: boolean) => {
      const txMock = setupTxMock();
      txMock.viewerChannelDailyStat.findFirst.mockResolvedValue({
        watchSeconds: 3600,
        source: "message",
      });
      if (clearMarker) {
        txMock.viewerMessageClearMarker.findFirst.mockResolvedValue({ id: "marker-1" });
      }
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        {
          startedAt: new Date("2026-02-26T09:00:00.000Z"),
          endedAt: new Date("2026-02-26T12:00:00.000Z"),
        },
      ]);
      (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
        { timestamp: new Date("2026-02-26T10:00:00.000Z") },
        { timestamp: new Date("2026-02-26T10:10:00.000Z") },
      ]);
      await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });
      return (txMock.$executeRaw as jest.Mock).mock.calls
        .map((args: unknown[]) => JSON.stringify(args))
        .join(" ");
    };

    const sqlText = await setupDownward(false);
    expect(sqlText).toContain("UPDATE ");
    expect(sqlText).toContain("viewer_channel_lifetime_stats");
    expect(sqlText).toContain("totalWatchTimeMinutes");
    expect(sqlText).toContain("viewer_channel_summary");
    expect(sqlText).toContain("totalWatchMin");
    expect(sqlText).toContain("FLOOR(SUM(");
    expect(sqlText).toContain("/ 60)::integer FROM viewer_channel_daily_stats");

    const clearSqlText = await setupDownward(true);
    expect(clearSqlText).not.toContain("viewer_channel_lifetime_stats");
    expect(clearSqlText).not.toContain("viewer_channel_summary");
  });

  // UO：同日第二場 session 尚未建立（stream-status 每 5 分鐘）但
  // channel 已標記直播中時，補虛擬場次，留言不再被上一場截成 0 秒
  it("uses virtual session for live stream without session row yet (UO)", async () => {
    const txMock = setupTxMock();
    txMock.channel.findUnique.mockResolvedValue({
      isLive: true,
      currentStreamStartedAt: new Date("2026-02-26T12:00:00.000Z"),
    });
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T02:00:00.000Z"),
        endedAt: new Date("2026-02-26T04:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T12:02:30.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    // 起點 clamp 到開台 12:00、終點 12:12:30 => 750 秒（舊行為為 0）
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 750, messageCount: 1 }),
      })
    );
  });

  it("does not upsert when no messages found", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(prisma.streamSession.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.viewerChannelMessage.findMany).toHaveBeenCalledTimes(1);
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("splits sessions when message gap exceeds post buffer", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T10:00:00.000Z") },
      { timestamp: new Date("2026-02-26T11:00:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          watchSeconds: 1800,
          messageCount: 2,
        }),
        update: expect.objectContaining({
          watchSeconds: 1800,
        }),
      })
    );
  });

  it("clips final session end time by stream end", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T09:20:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T09:05:00.000Z") },
      { timestamp: new Date("2026-02-26T09:06:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // start clipped to 09:00, final end 09:16 => 960 seconds
          watchSeconds: 960,
        }),
        update: expect.objectContaining({
          watchSeconds: 960,
        }),
      })
    );
  });

  // 第 6 輪審查 BU：錯誤仍不往外丟，但回 false 讓呼叫端的 failed 計數是真的
  it("handles query failures without throwing and reports failure", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockRejectedValue(new Error("db down"));

    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true })
    ).resolves.toBe(false);

    expect(logger.error).toHaveBeenCalledWith("WatchTime", "更新觀看時數失敗", expect.any(Error));
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("clips split-session previous end by stream end", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T08:00:00.000Z"),
        endedAt: new Date("2026-02-26T09:20:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T09:00:00.000Z") },
      { timestamp: new Date("2026-02-26T09:40:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // first segment: 08:55 -> 09:10 => 900 sec; second segment clips to 0
          watchSeconds: 900,
        }),
      })
    );
  });

  it("clips split-session next start by stream start", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T10:00:00.000Z"),
        endedAt: null,
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T09:00:00.000Z") },
      { timestamp: new Date("2026-02-26T09:40:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // both inferred segments fall before stream start after clipping => 0 sec
          watchSeconds: 0,
        }),
      })
    );
  });

  it("finalizeAccumulator returns accumulator unchanged when session bounds are missing", () => {
    const acc = { currentStart: null, lastMessage: null, totalSeconds: 12 };
    expect(__watchTimeTestables.finalizeAccumulator(acc)).toEqual(acc);
  });

  it("counts the second stream on the same day (#10)", async () => {
    // 舊程式只取當日第一場，第二場的訊息會被第一場的 endedAt 壓到 0
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T10:00:00.000Z"),
      },
      {
        startedAt: new Date("2026-02-26T14:00:00.000Z"),
        endedAt: new Date("2026-02-26T15:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T09:30:00.000Z") },
      { timestamp: new Date("2026-02-26T14:30:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // 第一段 09:25->09:40 = 900 秒；第二段 14:25->14:40 = 900 秒
          watchSeconds: 1800,
        }),
      })
    );
  });

  it("counts cross-midnight stream messages on the next day (#10)", async () => {
    const nextDay = new Date("2026-02-27T10:00:00.000Z");
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T23:00:00.000Z"),
        endedAt: new Date("2026-02-27T01:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-27T00:02:00.000Z") },
      { timestamp: new Date("2026-02-27T00:20:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, nextDay, { allowOverwrite: true });

    // 重疊查詢必須找得到前一天開始的場
    expect(prisma.streamSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          channelId,
          startedAt: { lt: new Date("2026-02-28T00:00:00.000Z") },
          OR: [{ endedAt: null }, { endedAt: { gte: new Date("2026-02-27T00:00:00.000Z") } }],
        }),
      })
    );
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // 第一段起點 23:57 被 clamp 到當天 00:00：00:00->00:12 = 720 秒；
          // 第二段 00:15->00:30 = 900 秒
          watchSeconds: 1620,
        }),
      })
    );
  });

  it("clamps a segment ending after midnight to the day boundary (#10)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T23:00:00.000Z"),
        endedAt: new Date("2026-02-27T01:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T23:55:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // 23:50->00:05 被 clamp 到當天結束 00:00 = 600 秒（不含隔天的 5 分鐘）
          watchSeconds: 600,
        }),
      })
    );
  });

  it("counts post-stream chat as ~0 by clamping to the previous session end (#10)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T20:00:00.000Z"),
        endedAt: new Date("2026-02-26T22:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T22:03:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // 起點 21:58、終點 clamp 到 22:00 = 120 秒（與單場時代行為一致）
          watchSeconds: 120,
        }),
      })
    );
  });

  it("clamps pre-stream chat to the first session start (#10)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T20:00:00.000Z"),
        endedAt: new Date("2026-02-26T22:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T19:50:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 0 }),
      })
    );
  });

  it("picks the latest-started session when a stale unclosed session overlaps (#10)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      // 殘留未關閉的舊場（endedAt 一直是 null）
      { startedAt: new Date("2026-02-25T20:00:00.000Z"), endedAt: null },
      {
        startedAt: new Date("2026-02-26T20:00:00.000Z"),
        endedAt: new Date("2026-02-26T20:45:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T20:30:00.000Z") },
      { timestamp: new Date("2026-02-26T20:40:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // 取最晚開始的新場：終點 clamp 到 20:45，20:25->20:45 = 1200 秒
          //（若誤取殘留舊場，終點不 clamp，會是 1500 秒）
          watchSeconds: 1200,
        }),
      })
    );
  });

  it("uses the last message's session for a segment spanning two sessions (#10)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T20:00:00.000Z"),
        endedAt: new Date("2026-02-26T21:00:00.000Z"),
      },
      {
        startedAt: new Date("2026-02-26T21:05:00.000Z"),
        endedAt: new Date("2026-02-26T22:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T20:58:00.000Z") },
      { timestamp: new Date("2026-02-26T21:06:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // 兩則訊息差距 8 分鐘 < 10 分鐘，不拆段；終點用最後一則訊息的
          // B 場 clamp 到 21:16：20:53->21:16 = 1380 秒
          //（若誤用第一則訊息的 A 場 clamp 到 21:00，只剩 420 秒）
          watchSeconds: 1380,
        }),
      })
    );
  });

  it("does not double-count overlap when the message gap is 10-15 minutes (BM N1)", async () => {
    // 第 6 輪審查 BM：舊算法第一段 09:55->10:10，第二段 10:07->10:22，
    // 10:07~10:10 重疊被算兩次（1800 秒）。修正後第二段起點取前段終點 10:10。
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T10:00:00.000Z") },
      { timestamp: new Date("2026-02-26T10:12:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        // 09:55->10:22 = 1620 秒
        create: expect.objectContaining({ watchSeconds: 1620 }),
      })
    );
  });

  it("keeps segments contiguous without overlap at 14- and 15-minute gaps (BM N1)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T10:00:00.000Z") },
      { timestamp: new Date("2026-02-26T10:14:00.000Z") },
      { timestamp: new Date("2026-02-26T10:29:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        // 09:55->10:10、10:10->10:24、10:24->10:39，連續無重疊 = 09:55->10:39 = 2640 秒
        //（舊算法 900+900+900 = 2700 秒，多算 10:09~10:10 的 60 秒）
        create: expect.objectContaining({ watchSeconds: 2640 }),
      })
    );
  });

  it("does not pull the next segment start before a later session start (BM N1)", async () => {
    // 前段終點被 A 場 endedAt clamp 到 10:08；新段起點 clamp 到 B 場開始 10:09，
    // max 取 10:09，不會把兩場之間的下線空檔補進來。
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T10:08:00.000Z"),
      },
      {
        startedAt: new Date("2026-02-26T10:09:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T10:00:00.000Z") },
      { timestamp: new Date("2026-02-26T10:12:00.000Z") },
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        // 09:55->10:08 = 780 秒；10:09->10:22 = 780 秒
        create: expect.objectContaining({ watchSeconds: 1560 }),
      })
    );
  });

  it("does not overwrite extension-sourced rows (H2)", async () => {
    // 第 2 輪審查 H2：訊息推算是估算值，不能覆寫 extension 實測秒數。
    // raw upsert 帶 WHERE source <> 'extension'。
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T10:00:00.000Z") },
      { timestamp: new Date("2026-02-26T10:10:00.000Z") },
    ]);

    const txMock = setupTxMock();
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    const upsertCall = txMock.$executeRaw.mock.calls.find(([sql]) =>
      JSON.stringify(sql).includes("INSERT INTO viewer_channel_daily_stats")
    );
    expect(upsertCall).toBeDefined();
    expect(JSON.stringify(upsertCall![0])).toContain(
      "WHERE viewer_channel_daily_stats.source <> 'extension'"
    );
    // 資格查詢以 FOR SHARE 鎖住 viewer 列（第 2 輪審查 M6 殘留窗口）
    const eligibilityCall = txMock.$queryRaw.mock.calls.find(([sql]) =>
      JSON.stringify(sql).includes("FROM viewers")
    );
    expect(eligibilityCall).toBeDefined();
    expect(JSON.stringify(eligibilityCall![0])).toContain("FOR SHARE");
  });

  // UW：當日列已是 extension 實測時提早返回，不讀 session 與全部訊息
  //（舊行為算完整天訊息後 upsert 被 WHERE source <> 'extension' 丟棄）
  it("skips recalculation entirely when the daily row is extension-sourced (UW)", async () => {
    const txMock = setupTxMock();
    txMock.viewerChannelDailyStat.findFirst.mockResolvedValue({
      watchSeconds: 3600,
      source: "extension",
    });

    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true })
    ).resolves.toBe(true);

    expect(prisma.streamSession.findMany).not.toHaveBeenCalled();
    expect(prisma.viewerChannelMessage.findMany).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("skips the upsert when the viewer is ineligible (H2/M6)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    (prisma.viewerChannelMessage.findMany as jest.Mock).mockResolvedValue([
      { timestamp: new Date("2026-02-26T10:00:00.000Z") },
      { timestamp: new Date("2026-02-26T10:10:00.000Z") },
    ]);

    setupTxMock(false);
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).not.toHaveBeenCalled();
  });
});
