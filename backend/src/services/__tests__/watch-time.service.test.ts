jest.mock("../../db/prisma", () => ({
  prisma: {
    streamSession: {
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

// 實作改走 $transaction + raw upsert（只更新 estimated 欄、有效值取較大）。
// 用一個 spy 記錄每次 upsert 的 watchSeconds/messageCount，讓既有的斷言形狀不變。
const upsertSpy = jest.fn();

// 訊息改由 DB 端 window function 分段回傳。測試以逐則
// timestamp 描述案例、由 mockMessageSegments 用獨立的間隔邏輯轉成段列
// （相鄰間隔 >10 分鐘切段），SQL 本身的分段語意由 pg 整合測試驗證。
interface SegmentRow {
  firstAt: Date;
  lastAt: Date;
  messageCount: number;
}
let segmentRows: SegmentRow[] = [];
let lastTxMock: { $queryRaw: jest.Mock } | null = null;

function mockMessageSegments(timestamps: Date[]): void {
  const sorted = [...timestamps].sort((a, b) => a.getTime() - b.getTime());
  segmentRows = [];
  for (const ts of sorted) {
    const current = segmentRows[segmentRows.length - 1];
    if (current && ts.getTime() - current.lastAt.getTime() <= 10 * 60 * 1000) {
      current.lastAt = ts;
      current.messageCount += 1;
    } else {
      segmentRows.push({ firstAt: ts, lastAt: ts, messageCount: 1 });
    }
  }
}

function segmentQueryCalls(): unknown[][] {
  if (!lastTxMock) return [];
  return lastTxMock.$queryRaw.mock.calls.filter((call: unknown[]) =>
    JSON.stringify(call).includes("LAG(")
  );
}

function setupTxMock(eligible = true, boundRow: Record<string, unknown> = {}) {
  const txMock = {
    // 讀取搬進 tx，tx client 委派同一組 mock
    streamSession: prisma.streamSession,
    // 虛擬場次補償讀 channel live 狀態，預設非直播
    channel: { findUnique: jest.fn().mockResolvedValue(null) },
    viewerMessageClearMarker: { findFirst: jest.fn().mockResolvedValue(null) },
    viewerChannelDailyStat: { findFirst: jest.fn().mockResolvedValue(null) },
    // 資格查詢（FROM viewers）、段查詢（LAG(）與 daily upsert
    // （INSERT ... RETURNING）依 SQL 文字分流
    $queryRaw: jest.fn(async (sql: { strings?: string[]; values?: unknown[] }) => {
      const text = sql.strings ? sql.strings.join("?") : JSON.stringify(sql);
      if (text.includes("LAG(")) return segmentRows;
      if (text.includes("INSERT INTO viewer_channel_daily_stats")) {
        // VALUES 順序：viewerId, channelId, dayStart, watchSeconds,
        // estimatedWatchSeconds, messageCount, source
        const values = sql.values ?? [];
        upsertSpy({
          where: {
            viewerId_channelId_date: { viewerId: values[0], channelId: values[1] },
          },
          create: {
            viewerId: values[0],
            channelId: values[1],
            watchSeconds: values[3],
            estimatedWatchSeconds: values[4],
            messageCount: values[5],
          },
          update: { watchSeconds: values[3] },
        });
        return [{ watchSeconds: values[3] }];
      }
      return eligible ? [{ id: "viewer-1", ...boundRow }] : [];
    }),
    $executeRaw: jest.fn(async () => 1),
  };
  (prisma.$transaction as jest.Mock).mockImplementation(
    async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
  );
  lastTxMock = txMock;
  return txMock;
}

describe("watch-time.service updateViewerWatchTime", () => {
  const viewerId = "viewer-1";
  const channelId = "channel-1";
  const day = new Date("2026-02-26T10:00:00.000Z");

  beforeEach(() => {
    jest.clearAllMocks();
    upsertSpy.mockClear();
    segmentRows = [];
    setupTxMock();
  });

  // 暫時性 DB 錯誤往上拋（呼叫端不消耗次數上限），非暫時性回 false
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
    expect(segmentQueryCalls()).toHaveLength(0);
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("recalculates and upserts when allowOverwrite is true", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T10:10:00.000Z"),
    ]);
    (upsertSpy as jest.Mock).mockResolvedValue({});

    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true })
    ).resolves.toBe(true);

    expect(prisma.streamSession.findMany).toHaveBeenCalledTimes(1);
    expect(segmentQueryCalls()).toHaveLength(1);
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

  // 有清除標記時 upsert 走 GREATEST 保留既有時數
  it("uses GREATEST when a clear marker exists today (SJ)", async () => {
    const txMock = setupTxMock();
    txMock.viewerMessageClearMarker.findFirst.mockResolvedValue({ id: "marker-1" });
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([new Date("2026-02-26T10:00:00.000Z")]);
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });
    const sqlText = (txMock.$queryRaw as jest.Mock).mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .join(" ");
    expect(sqlText).toContain("GREATEST");
  });

  // 下修同步分支原本 mock 恆回 null 從未執行。prevDaily 為
  // 非 extension 且新秒數較小時，lifetime 與摘要都要以 daily 總和重算；
  // 有清除標記時不得下修（GREATEST 保留），改為只升不降同步。
  it("syncs lifetime and summary down when recalculation lowers daily (VE)", async () => {
    const setupDownward = async (clearMarker: boolean) => {
      const txMock = setupTxMock();
      txMock.viewerChannelDailyStat.findFirst.mockResolvedValue({
        watchSeconds: 3600,
        measuredWatchSeconds: 0,
        estimatedWatchSeconds: 3600,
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
      mockMessageSegments([
        new Date("2026-02-26T10:00:00.000Z"),
        new Date("2026-02-26T10:10:00.000Z"),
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

    // 清除標記時不精確覆寫下修，但做只升
    // 不降同步（col < minutes 才寫），讓 lifetime 跟上 daily 保留值。
    const clearSqlText = await setupDownward(true);
    expect(clearSqlText).toContain("viewer_channel_lifetime_stats");
    expect(clearSqlText).toContain("viewer_channel_summary");
    expect(clearSqlText).toContain("< e.minutes");
    expect(clearSqlText).not.toContain("= COALESCE((");
  });

  // 上修（與 prevDaily 不存在）同 tx
  // 只升同步 lifetime/summary，不等每日 job；重算待辦同 tx 刪除。
  it("syncs lifetime and summary up on upward recalculation and deletes queue row (WN)", async () => {
    const setupUpward = async (prevWatchSeconds: number | null) => {
      const txMock = setupTxMock();
      if (prevWatchSeconds !== null) {
        txMock.viewerChannelDailyStat.findFirst.mockResolvedValue({
          watchSeconds: prevWatchSeconds,
          measuredWatchSeconds: 0,
          estimatedWatchSeconds: prevWatchSeconds,
        });
      }
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        {
          startedAt: new Date("2026-02-26T09:00:00.000Z"),
          endedAt: new Date("2026-02-26T12:00:00.000Z"),
        },
      ]);
      mockMessageSegments([
        new Date("2026-02-26T10:00:00.000Z"),
        new Date("2026-02-26T10:10:00.000Z"),
      ]);
      await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });
      return (txMock.$executeRaw as jest.Mock).mock.calls
        .map((args: unknown[]) => JSON.stringify(args))
        .join(" ");
    };

    for (const prev of [60, null]) {
      const sqlText = await setupUpward(prev);
      // 只升同步：兩表都以 daily 總和為準、col < minutes 才寫
      expect(sqlText).toContain("UPDATE viewer_channel_lifetime_stats t");
      expect(sqlText).toContain("UPDATE viewer_channel_summary t");
      expect(sqlText).toContain("FLOOR(SUM(");
      expect(sqlText).toContain("< e.minutes");
      expect(sqlText).not.toContain("= COALESCE((");
      // 待辦同 tx 刪除
      expect(sqlText).toContain("DELETE FROM watch_time_recalc_queue");
    }
  });

  // 不合資格提早 return 前也要刪待辦，否則補撈無限重排
  it("deletes queue row even when viewer is ineligible (WN)", async () => {
    const txMock = setupTxMock(false);
    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true })
    ).resolves.toBe(true);
    const sqlText = (txMock.$executeRaw as jest.Mock).mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .join(" ");
    expect(sqlText).toContain("DELETE FROM watch_time_recalc_queue");
    expect(sqlText).not.toContain("INSERT INTO viewer_channel_daily_stats");
  });

  // 拆分重構的順序護欄。DELETE 位置（advisory lock →
  // FOR SHARE 資格 → DELETE 待辦 → 提早 return 判斷）移錯會與刪帳
  // tx 死鎖或讓待辦被補撈無限重排，只驗存在擋不住，須驗呼叫順序。
  it("runs lock, eligibility, queue delete and writes in order (XH)", async () => {
    const txMock = setupTxMock();
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([new Date("2026-02-26T10:00:00.000Z")]);
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    const events: Array<[number, string]> = [];
    const collectRaw = (mock: jest.Mock, label: (text: string) => string) => {
      mock.mock.calls.forEach((args: unknown[], i: number) => {
        events.push([mock.mock.invocationCallOrder[i]!, label(JSON.stringify(args))]);
      });
    };
    collectRaw(txMock.$executeRaw as jest.Mock, (text) =>
      text.includes("pg_advisory_xact_lock")
        ? "advisory"
        : text.includes("DELETE FROM watch_time_recalc_queue")
          ? "deleteQueue"
          : text.includes("INSERT INTO viewer_channel_daily_stats")
            ? "insertDaily"
            : text.includes("viewer_channel_lifetime_stats")
              ? "lifetime"
              : "summary"
    );
    collectRaw(txMock.$queryRaw as jest.Mock, (text) =>
      text.includes("FOR SHARE")
        ? "eligibility"
        : text.includes("INSERT INTO viewer_channel_daily_stats")
          ? "insertDaily"
          : "segments"
    );
    events.push([
      txMock.viewerChannelDailyStat.findFirst.mock.invocationCallOrder[0]!,
      "prevDaily",
    ]);
    events.push([
      (prisma.streamSession.findMany as jest.Mock).mock.invocationCallOrder[0]!,
      "sessions",
    ]);
    events.push([txMock.channel.findUnique.mock.invocationCallOrder[0]!, "channel"]);
    events.push([
      txMock.viewerMessageClearMarker.findFirst.mock.invocationCallOrder[0]!,
      "clearMarker",
    ]);
    events.sort((a, b) => a[0] - b[0]);
    expect(events.map(([, label]) => label)).toEqual([
      "advisory",
      "eligibility",
      "deleteQueue",
      "prevDaily",
      "sessions",
      "channel",
      "segments",
      "clearMarker",
      "insertDaily",
      "lifetime",
      "summary",
    ]);
  });

  // 下修判斷用捨入後秒數且嚴格小於。同值（1500）與捨入前
  // 1499.6（捨入後 1500）都不得走精確覆寫下修，否則 lifetime 被拉低。
  it("does not revise down when rounded seconds equal prevDaily (XH)", async () => {
    const setupEqual = async (firstMessage: string) => {
      const txMock = setupTxMock();
      txMock.viewerChannelDailyStat.findFirst.mockResolvedValue({
        watchSeconds: 1500,
        measuredWatchSeconds: 0,
        estimatedWatchSeconds: 1500,
      });
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        {
          startedAt: new Date("2026-02-26T09:00:00.000Z"),
          endedAt: new Date("2026-02-26T12:00:00.000Z"),
        },
      ]);
      mockMessageSegments([new Date(firstMessage), new Date("2026-02-26T10:10:00.000Z")]);
      await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });
      return (txMock.$executeRaw as jest.Mock).mock.calls
        .map((args: unknown[]) => JSON.stringify(args))
        .join(" ");
    };

    for (const first of ["2026-02-26T10:00:00.000Z", "2026-02-26T10:00:00.400Z"]) {
      const sqlText = await setupEqual(first);
      expect(sqlText).not.toContain("= COALESCE((");
      expect(sqlText).toContain("< e.minutes");
    }
  });

  // 同日第二場 session 尚未建立（stream-status 每 5 分鐘）但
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
    mockMessageSegments([new Date("2026-02-26T12:02:30.000Z")]);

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
    mockMessageSegments([]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(prisma.streamSession.findMany).toHaveBeenCalledTimes(1);
    expect(segmentQueryCalls()).toHaveLength(1);
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("splits sessions when message gap exceeds post buffer", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T11:00:00.000Z"),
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
    mockMessageSegments([
      new Date("2026-02-26T09:05:00.000Z"),
      new Date("2026-02-26T09:06:00.000Z"),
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

  // 錯誤仍不往外丟，但回 false 讓呼叫端的 failed 計數是真的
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
    mockMessageSegments([
      new Date("2026-02-26T09:00:00.000Z"),
      new Date("2026-02-26T09:40:00.000Z"),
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
    mockMessageSegments([
      new Date("2026-02-26T09:00:00.000Z"),
      new Date("2026-02-26T09:40:00.000Z"),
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
    expect(__watchTimeTestables.finalizeAccumulator(acc, [])).toEqual(acc);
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
    mockMessageSegments([
      new Date("2026-02-26T09:30:00.000Z"),
      new Date("2026-02-26T14:30:00.000Z"),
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
    mockMessageSegments([
      new Date("2026-02-27T00:02:00.000Z"),
      new Date("2026-02-27T00:20:00.000Z"),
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
    mockMessageSegments([new Date("2026-02-26T23:55:00.000Z")]);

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
    mockMessageSegments([new Date("2026-02-26T22:03:00.000Z")]);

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
    mockMessageSegments([new Date("2026-02-26T19:50:00.000Z")]);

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
    mockMessageSegments([
      new Date("2026-02-26T20:30:00.000Z"),
      new Date("2026-02-26T20:40:00.000Z"),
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
    mockMessageSegments([
      new Date("2026-02-26T20:58:00.000Z"),
      new Date("2026-02-26T21:06:00.000Z"),
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          // 兩則訊息差距 8 分鐘 < 10 分鐘，不拆段；區段 20:53->21:16
          // 與兩場交集：A 場 20:53->21:00 加 B 場 21:05->21:16，
          // 兩場間 5 分鐘空檔不計 = 1080 秒
          //（若誤用第一則訊息的 A 場 clamp 到 21:00，只剩 420 秒）
          watchSeconds: 1080,
        }),
      })
    );
  });

  it("does not double-count overlap when the message gap is 10-15 minutes (BM N1)", async () => {
    // 舊算法第一段 09:55->10:10，第二段 10:07->10:22，
    // 10:07~10:10 重疊被算兩次（1800 秒）。修正後第二段起點取前段終點 10:10。
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T10:12:00.000Z"),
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
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T10:14:00.000Z"),
      new Date("2026-02-26T10:29:00.000Z"),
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
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T10:12:00.000Z"),
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        // 09:55->10:08 = 780 秒；10:09->10:22 = 780 秒
        create: expect.objectContaining({ watchSeconds: 1560 }),
      })
    );
  });

  it("recalculates estimated column on measured days without overwriting measured", async () => {
    // 拆欄後實測日照樣重算推算：upsert 只更新 estimated 欄、
    // 有效值 GREATEST(measured, estimated)，不再用 WHERE 擋掉。
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T10:10:00.000Z"),
    ]);

    const txMock = setupTxMock();
    txMock.viewerChannelDailyStat.findFirst.mockResolvedValue({
      watchSeconds: 5000,
      measuredWatchSeconds: 5000,
      estimatedWatchSeconds: 0,
    });
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    const upsertCall = txMock.$queryRaw.mock.calls.find(([sql]) =>
      JSON.stringify(sql).includes("INSERT INTO viewer_channel_daily_stats")
    );
    expect(upsertCall).toBeDefined();
    const sqlText = JSON.stringify(upsertCall![0]);
    expect(sqlText).toContain("estimatedWatchSeconds");
    expect(sqlText).not.toContain("WHERE viewer_channel_daily_stats.source <> 'extension'");
    // 資格查詢以 FOR SHARE 鎖住 viewer 列
    const eligibilityCall = txMock.$queryRaw.mock.calls.find(([sql]) =>
      JSON.stringify(sql).includes("FROM viewers")
    );
    expect(eligibilityCall).toBeDefined();
    expect(JSON.stringify(eligibilityCall![0])).toContain("FOR SHARE");
  });

  // 每日開關同日關→開：段查詢下界 = 重開界線（毫秒向上進位到秒），
  // 關閉期間訊息不進重算；首則回推起點夾在界線；舊推算以 GREATEST
  // 保留不被界線後重算抹掉。
  it("bounds recalculation at dailyWatchTimeResumedAt", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([new Date("2026-02-26T10:31:00.000Z")]);
    const txMock = setupTxMock(true, {
      consentedAt: new Date("2026-02-20T00:00:00.000Z"),
      collectionResumedAt: null,
      dailyWatchTimeResumedAt: new Date("2026-02-26T10:30:00.500Z"),
    });

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    const segmentCall = segmentQueryCalls()[0]!;
    expect(JSON.stringify(segmentCall)).toContain("2026-02-26 10:30:01");
    // 起點夾界線 10:30:00.500（非回推的 10:26），終點 10:41，
    // 推算約 659.5 秒四捨五入 660；無夾會是 900。
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 660, messageCount: 1 }),
      })
    );
    const upsertCall = txMock.$queryRaw.mock.calls.find(([sql]) =>
      JSON.stringify(sql).includes("INSERT INTO viewer_channel_daily_stats")
    );
    expect(JSON.stringify(upsertCall![0])).toContain("GREATEST");
  });

  // 暫停→恢復界線只夾界線後段的回推起點，不排除暫停前同日
  // 合法訊息：段查詢下界仍是當日開始。界線兩側都有留言時
  // 界線前段須完整保留，見下方回歸案例。
  it("clamps pre-message buffer at collectionResumedAt without excluding earlier messages", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([new Date("2026-02-26T10:31:00.000Z")]);
    setupTxMock(true, {
      consentedAt: new Date("2026-02-20T00:00:00.000Z"),
      collectionResumedAt: new Date("2026-02-26T10:30:00.000Z"),
      dailyWatchTimeResumedAt: null,
    });

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    const segmentCall = segmentQueryCalls()[0]!;
    expect(JSON.stringify(segmentCall)).toContain("2026-02-26 00:00:00");
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 660, messageCount: 1 }),
      })
    );
  });

  // 界線兩側都有留言的回歸案例：界線前合法段不得被夾成 0 秒，
  // 界線後段回推起點仍須夾在界線。以下案例共用 session
  // 08:00-13:00，同意時刻預設在多日前。
  async function recalcWithBounds(
    messages: string[],
    boundRow: Record<string, unknown>,
    sessionEndedAt = "2026-02-26T13:00:00.000Z"
  ): Promise<void> {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T08:00:00.000Z"),
        endedAt: new Date(sessionEndedAt),
      },
    ]);
    mockMessageSegments(messages.map((m) => new Date(m)));
    setupTxMock(true, {
      consentedAt: new Date("2026-02-20T00:00:00.000Z"),
      collectionResumedAt: null,
      dailyWatchTimeResumedAt: null,
      ...boundRow,
    });
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });
  }

  function expectWatchSeconds(watchSeconds: number, messageCount: number): void {
    expect(upsertSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds, messageCount }),
      })
    );
  }

  it("keeps pre-bound segment and clamps post-bound backfill at collectionResumedAt", async () => {
    // 界線 10:40；界線前段 09:30-10:20（起點 09:25、終點 10:30
    // 共 3900 秒），界線後 10:42 一則回推夾在 10:40、終點 10:52
    // 共 720 秒。整段夾最晚界線會只剩 720，完全不夾會是 4800。
    await recalcWithBounds(
      [
        "2026-02-26T09:30:00.000Z",
        "2026-02-26T09:40:00.000Z",
        "2026-02-26T09:50:00.000Z",
        "2026-02-26T10:00:00.000Z",
        "2026-02-26T10:10:00.000Z",
        "2026-02-26T10:20:00.000Z",
        "2026-02-26T10:42:00.000Z",
      ],
      { collectionResumedAt: new Date("2026-02-26T10:40:00.000Z") }
    );
    expectWatchSeconds(4620, 7);
  });

  it("clamps each segment by the latest bound not after its first message", async () => {
    // 同意 10:30、恢復 11:05 兩條界線：10:31 段夾同意界線
    // （10:30-10:41 共 660 秒），不被較晚的恢復界線抹掉；
    // 12:00 段 11:55-12:10 共 900 秒。
    await recalcWithBounds(["2026-02-26T10:31:00.000Z", "2026-02-26T12:00:00.000Z"], {
      consentedAt: new Date("2026-02-26T10:30:00.000Z"),
      collectionResumedAt: new Date("2026-02-26T11:05:00.000Z"),
    });
    expectWatchSeconds(1560, 2);

    // 每日重開 10:30、恢復 11:05 同理，且段查詢下界是每日界線。
    upsertSpy.mockClear();
    await recalcWithBounds(["2026-02-26T10:31:00.000Z", "2026-02-26T12:00:00.000Z"], {
      collectionResumedAt: new Date("2026-02-26T11:05:00.000Z"),
      dailyWatchTimeResumedAt: new Date("2026-02-26T10:30:00.000Z"),
    });
    expectWatchSeconds(1560, 2);
    expect(JSON.stringify(segmentQueryCalls()[0])).toContain("2026-02-26 10:30:00");
  });

  it("clamps backfill when the first message is at or just before the bound", async () => {
    // 首則恰在界線 10:30：起點夾界線，10:30-10:40 共 600 秒。
    await recalcWithBounds(["2026-02-26T10:30:00.000Z"], {
      collectionResumedAt: new Date("2026-02-26T10:30:00.000Z"),
    });
    expectWatchSeconds(600, 1);

    // 首則早界線 200 毫秒（時鐘差）：容差內仍夾，約 600 秒，
    // 不把 5 分鐘回推漏進暫停期間（不夾會是 900 秒）。
    upsertSpy.mockClear();
    await recalcWithBounds(["2026-02-26T10:29:59.800Z"], {
      collectionResumedAt: new Date("2026-02-26T10:30:00.000Z"),
    });
    expectWatchSeconds(600, 1);
  });

  it("counts a continuous segment spanning the bound from its pre-bound start", async () => {
    // 段首 10:20 在界線 10:30 前、段內間隔都在 10 分鐘內跨過
    // 界線：整段 10:15-10:43 共 1680 秒，跨界間隔與後延同理
    // 計入。暫停期間訊息不入庫，但暫停前後留言間隔不超過
    // 10 分鐘時仍屬同段，暫停的幾分鐘也一併計入。
    await recalcWithBounds(
      ["2026-02-26T10:20:00.000Z", "2026-02-26T10:28:00.000Z", "2026-02-26T10:33:00.000Z"],
      { collectionResumedAt: new Date("2026-02-26T10:30:00.000Z") }
    );
    expectWatchSeconds(1680, 3);
  });

  it("does not double count when the pre-bound segment end overlaps the next segment", async () => {
    // 10:25 段終點 10:35 已越過界線 10:30；10:36 段起點取
    // 前段終點（重疊修正），10:20-10:35 共 900 秒加
    // 10:35-10:46 共 660 秒。
    await recalcWithBounds(["2026-02-26T10:25:00.000Z", "2026-02-26T10:36:00.000Z"], {
      collectionResumedAt: new Date("2026-02-26T10:30:00.000Z"),
    });
    expectWatchSeconds(1560, 2);
  });

  it("keeps the day segment when the bound falls on the next day", async () => {
    // 恢復界線在隔日 00:05，當天 23:40、23:48 留言段起點
    // 23:35、終點 23:58 共 1380 秒，不得被隔日界線夾成 0。
    await recalcWithBounds(
      ["2026-02-26T23:40:00.000Z", "2026-02-26T23:48:00.000Z"],
      { collectionResumedAt: new Date("2026-02-27T00:05:00.000Z") },
      "2026-02-27T01:00:00.000Z"
    );
    expectWatchSeconds(1380, 2);
  });

  it("skips the upsert when the viewer is ineligible (H2/M6)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T10:10:00.000Z"),
    ]);

    setupTxMock(false);
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).not.toHaveBeenCalled();
  });

  // 段查詢 SQL 形狀——window function 分段、COUNT 轉 integer
  // （否則 pg 回 BigInt 相加丟錯）、GROUP BY 後 ORDER BY grp 保證段序。
  it("queries message segments with window function instead of all timestamps (WH)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T09:00:00.000Z"),
        endedAt: new Date("2026-02-26T12:00:00.000Z"),
      },
    ]);
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T10:09:00.000Z"),
      new Date("2026-02-26T11:00:00.000Z"),
    ]);

    await expect(
      updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true })
    ).resolves.toBe(true);

    const calls = segmentQueryCalls();
    expect(calls).toHaveLength(1);
    const sqlText = JSON.stringify(calls[0]);
    expect(sqlText).toContain("COUNT(*)::integer");
    expect(sqlText).toContain("ORDER BY grp");
    expect(sqlText).toContain("viewer_channel_messages");
    // 段一 09:55-10:19=1440、段二 10:55-11:10=900，messageCount 為段則數總和
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 2340, messageCount: 3 }),
      })
    );
  });

  // 當天無場次（沒開台）時離線留言不記推算時數，但 messageCount
  // 照記、daily 照 upsert（source 標 message，對帳不誤報未重算）。
  it("counts no watch time on a day without any session (AIL)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    mockMessageSegments([
      new Date("2026-02-26T10:00:00.000Z"),
      new Date("2026-02-26T11:00:00.000Z"),
    ]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 0, messageCount: 2 }),
      })
    );

    // UTC 午夜前關台、午夜後留言：隔天查無重疊場次，同樣不記
    upsertSpy.mockClear();
    mockMessageSegments([new Date("2026-02-27T00:01:00.000Z")]);
    await updateViewerWatchTime(viewerId, channelId, new Date("2026-02-27T10:00:00.000Z"), {
      allowOverwrite: true,
    });
    expect(upsertSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 0, messageCount: 1 }),
      })
    );
  });

  // 既有灌水列在離線日重算時下修到 0，lifetime/summary 精確覆寫
  it("revises inflated offline-day estimate down to zero (AIL)", async () => {
    const txMock = setupTxMock();
    txMock.viewerChannelDailyStat.findFirst.mockResolvedValue({
      watchSeconds: 900,
      measuredWatchSeconds: 0,
      estimatedWatchSeconds: 900,
    });
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    mockMessageSegments([new Date("2026-02-26T10:00:00.000Z")]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 0, messageCount: 1 }),
      })
    );
    const sqlText = (txMock.$executeRaw as jest.Mock).mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .join(" ");
    expect(sqlText).toContain("= COALESCE((");
  });

  // 無任何 session 但 channel 直播中（虛擬場次）仍計時：
  // 「正在直播但場次未建」與「沒開台」靠 isLive 區分
  it("counts via virtual session when live with no session rows at all (AIL)", async () => {
    const txMock = setupTxMock();
    txMock.channel.findUnique.mockResolvedValue({
      isLive: true,
      currentStreamStartedAt: new Date("2026-02-26T12:00:00.000Z"),
    });
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    mockMessageSegments([new Date("2026-02-26T12:02:30.000Z")]);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ watchSeconds: 750, messageCount: 1 }),
      })
    );
  });

  // 兩場之間的離線空檔留言不間斷，區段跨過空檔：只計場內交集，
  // 空檔不因 clamp 兩端碰不到而整段灌入
  it("excludes the offline gap between sessions from a bridging segment (AIL)", async () => {
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
      {
        startedAt: new Date("2026-02-26T08:00:00.000Z"),
        endedAt: new Date("2026-02-26T10:00:00.000Z"),
      },
      {
        startedAt: new Date("2026-02-26T13:30:00.000Z"),
        endedAt: new Date("2026-02-26T16:00:00.000Z"),
      },
    ]);
    // 12:00 起每 9 分鐘一則到 13:57，間隔都在 10 分鐘內不切段
    const timestamps: Date[] = [];
    for (let minute = 12 * 60; minute <= 13 * 60 + 57; minute += 9) {
      timestamps.push(new Date(Date.UTC(2026, 1, 26, 0, minute)));
    }
    mockMessageSegments(timestamps);

    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });

    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        // 區段 11:55->14:07 與場次交集只有 B 場 13:30->14:07 = 2220 秒
        create: expect.objectContaining({ watchSeconds: 2220 }),
      })
    );
  });

  // 無場次且末則留言還很新（可能剛開台、isLive/session 未到）：
  // 延後重算一次；留言已舊則不延後
  it("defers one recalculation when no session but the last message is fresh (AIL)", async () => {
    const txMock = setupTxMock();
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    const now = new Date();
    mockMessageSegments([now]);

    await updateViewerWatchTime(viewerId, channelId, now, { allowOverwrite: true });

    const sqlText = (txMock.$executeRaw as jest.Mock).mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .join(" ");
    expect(sqlText).toContain("INSERT INTO watch_time_recalc_queue");

    const oldTxMock = setupTxMock();
    (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
    mockMessageSegments([new Date("2026-02-26T10:00:00.000Z")]);
    await updateViewerWatchTime(viewerId, channelId, day, { allowOverwrite: true });
    const oldSqlText = (oldTxMock.$executeRaw as jest.Mock).mock.calls
      .map((args: unknown[]) => JSON.stringify(args))
      .join(" ");
    expect(oldSqlText).not.toContain("INSERT INTO watch_time_recalc_queue");
  });

  // 段累加與逐則累加等價的性質測試。隨機留言（間隔含 0、
  // 恰 10 分鐘、多 1ms、10-15 分鐘重疊區）、隨機收集界線
  // （0-3 條）與隨機場次（1-3 場、
  // 含未關閉場；零場次另有專案，兩邊同為 0 不具鑑別力），
  // 兩邊秒數必須完全相等（浮點路徑相同，不用近似比對）。
  it("segment accumulation equals per-message accumulation on randomized cases (WH)", () => {
    const { accumulateWatchTime, accumulateSegment, finalizeAccumulator } = __watchTimeTestables;
    // 固定種子 LCG，失敗可重現
    let seed = 20261225;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const dayStart = new Date("2026-02-26T00:00:00.000Z");
    const dayEnd = new Date("2026-02-27T00:00:00.000Z");
    const gapChoicesMs = [
      0,
      60_000,
      9 * 60_000,
      10 * 60_000,
      10 * 60_000 + 1,
      12 * 60_000,
      15 * 60_000,
      45 * 60_000,
    ];

    for (let trial = 0; trial < 300; trial++) {
      const sessionCount = 1 + Math.floor(rand() * 3);
      const sessions = Array.from({ length: sessionCount }, (_, i) => {
        const startedAt = new Date(dayStart.getTime() + (i * 6 + rand() * 3) * 3600_000);
        const endedAt =
          rand() < 0.25 ? null : new Date(startedAt.getTime() + (1 + rand() * 4) * 3600_000);
        return { startedAt, endedAt };
      }).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());

      const messageCount = 1 + Math.floor(rand() * 40);
      const timestamps: Date[] = [];
      let cursor = dayStart.getTime() + Math.floor(rand() * 3600_000);
      for (let i = 0; i < messageCount; i++) {
        timestamps.push(new Date(cursor));
        cursor += gapChoicesMs[Math.floor(rand() * gapChoicesMs.length)]!;
        if (cursor >= dayEnd.getTime()) break;
      }

      const boundCount = Math.floor(rand() * 4);
      const bounds = Array.from(
        { length: boundCount },
        () => new Date(dayStart.getTime() + Math.floor(rand() * 24 * 3600_000))
      );

      let perMessage = { currentStart: null, lastMessage: null, totalSeconds: 0 } as Parameters<
        typeof accumulateWatchTime
      >[0];
      for (const ts of timestamps) {
        perMessage = accumulateWatchTime(perMessage, ts, sessions, dayStart, dayEnd, bounds);
      }
      const expected = finalizeAccumulator(perMessage, sessions, dayStart, dayEnd).totalSeconds;

      mockMessageSegments(timestamps);
      let perSegment = { currentStart: null, lastMessage: null, totalSeconds: 0 } as Parameters<
        typeof accumulateSegment
      >[0];
      for (const segment of segmentRows) {
        perSegment = accumulateSegment(perSegment, segment, sessions, dayStart, dayEnd, bounds);
      }
      const actual = finalizeAccumulator(perSegment, sessions, dayStart, dayEnd).totalSeconds;

      expect(actual).toBe(expected);
    }
  });
});
