/**
 * Tests for heartbeat server-side validation (listen-channels is covered in
 * viewer.routes.listen-channels.test.ts).
 * Uses small env limits so the buffer-full and daily-cap paths are reachable.
 */

// Set env vars BEFORE module load
process.env.HEARTBEAT_BUFFER_MAX_SIZE = "2";
process.env.HEARTBEAT_DAILY_VIEWER_CAP_SECONDS = "100";

jest.mock("../../../db/prisma", () => ({
  prisma: {
    channel: { findFirst: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
  },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    delete: jest.fn(),
    invalidateTag: jest.fn().mockResolvedValue(0),
  },
}));

jest.mock("../../../utils/jwt.utils", () => ({
  signExtensionToken: jest.fn(),
  verifyAccessToken: jest.fn(),
}));

jest.mock("../../../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn(),
}));

jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
  PrismaClient: jest.fn(),
}));

// controller 也用 createHash（log 截短 hash），保留真實 crypto
jest.mock("crypto", () => ({
  ...jest.requireActual("crypto"),
  randomUUID: jest.fn(() => "test-uuid"),
}));

import type { Response } from "express";
import type { ExtensionAuthRequest } from "../extension.middleware";
import { prisma } from "../../../db/prisma";

// The heartbeat service reads HEARTBEAT_BUFFER_MAX_SIZE / HEARTBEAT_DAILY_VIEWER_CAP_SECONDS
// into module-level constants. Static imports are hoisted above the process.env assignments
// at the top of this file, so load with require() here, after the env vars are set.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const controller = require("../extension.controller") as typeof import("../extension.controller");
const heartbeatService =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../heartbeat-ingest.service") as typeof import("../heartbeat-ingest.service");
const { postHeartbeatHandler } = controller;
const {
  flushHeartbeatBuffer,
  stopAcceptingHeartbeats,
  drainHeartbeatsForShutdown,
  _resetHeartbeatStateForTesting,
} = heartbeatService;

function makeRes(): Response {
  const res = { status: jest.fn(), json: jest.fn() } as unknown as Response;
  (res.status as jest.Mock).mockReturnValue(res);
  return res;
}

function makeReq(overrides: Partial<ExtensionAuthRequest> = {}): ExtensionAuthRequest {
  return { cookies: {}, body: {}, headers: {}, ...overrides } as ExtensionAuthRequest;
}

async function sendHeartbeat(
  viewerId: string,
  channelName: string,
  duration: number,
  timestamp: string,
  sentAt?: string
): Promise<Response> {
  const res = makeRes();
  await postHeartbeatHandler(
    makeReq({
      extensionUser: { viewerId },
      body: { channelName, duration, timestamp, ...(sentAt ? { sentAt } : {}) },
    }),
    res
  );
  return res;
}

interface TxMockOptions {
  dedupKeys: string[];
  overlapRows?: Array<{
    viewerId: string;
    channelId: string;
    heartbeatTimestamp: Date;
    durationSeconds: number;
  }>;
  dailyRows?: Array<{
    viewerId: string;
    channelId: string;
    date: Date;
    watchSeconds: number;
    measuredWatchSeconds?: number;
    estimatedWatchSeconds?: number;
    source: string;
  }>;
  // daily upsert CTE 回傳取代前後的秒數，
  // lifetime 分鐘增量 = max(0, floor(new/60) - floor(old/60))。
  dailyDeltaRows?: Array<{
    viewerId: string;
    channelId: string;
    date: Date;
    oldWatchSeconds: number;
    newWatchSeconds: number;
  }>;
}

/** 遞迴收集 tagged-template / Prisma.Sql 參數裡的所有數字值。 */
function collectNumericParams(value: unknown, out: number[] = []): number[] {
  if (typeof value === "number") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectNumericParams(item, out);
  } else if (value && typeof value === "object" && "values" in value) {
    collectNumericParams((value as { values: unknown }).values, out);
  }
  return out;
}

/** txMock：依 SQL 樣板文字分辨查詢種類，回傳設定好的資料。 */
function makeTxMock({
  dedupKeys,
  overlapRows = [],
  dailyRows = [],
  dailyDeltaRows,
}: TxMockOptions) {
  const txMock = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn(async (...args: unknown[]) => {
      const sqlText = JSON.stringify(args[0]);
      if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
        return dedupKeys.map((dedupKey) => ({ dedupKey }));
      }
      // daily upsert 的 CTE（WITH old/up ... RETURNING）
      // 回傳設定好的變化量列；沒設定時回空陣列，lifetime 走 fallback。
      if (sqlText.includes("INSERT INTO viewer_channel_daily_stats")) {
        return dailyDeltaRows ?? [];
      }
      // flush 時的 viewer 資格查詢——回傳本批的 viewer 為合格
      if (sqlText.includes("FROM viewers")) {
        return Array.from(new Set(dedupKeys.map((key) => key.split(":")[0]))).map((id) => ({
          id,
        }));
      }
      if (sqlText.includes("FROM extension_heartbeat_dedups")) {
        return overlapRows;
      }
      if (sqlText.includes("FROM viewer_channel_daily_stats")) {
        // 未明寫拆欄時依 source 推導（舊碼列形狀，寫入時正規化）
        return dailyRows.map((row) => ({
          measuredWatchSeconds: row.source === "extension" ? row.watchSeconds : 0,
          estimatedWatchSeconds: row.source === "extension" ? 0 : row.watchSeconds,
          ...row,
        }));
      }
      return [];
    }),
  };
  (prisma.$transaction as jest.Mock).mockImplementation(
    async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
  );
  return txMock;
}

beforeEach(() => {
  jest.useFakeTimers();
  // fixture 以 Date.now() 往回推 60/120 秒造心跳，若剛好在 UTC 午夜後
  // 幾分鐘內執行，區段會跨 UTC 日界被分到前一天，daily cap 斷言隨之 flaky。
  // 固定系統時間到「今天 UTC 正午」，讓所有相對時間 fixture 遠離日界。
  const utcNoonToday = new Date();
  utcNoonToday.setUTCHours(12, 0, 0, 0);
  jest.setSystemTime(utcNoonToday);
  jest.resetAllMocks();
  _resetHeartbeatStateForTesting();
  (prisma.channel.findFirst as jest.Mock).mockImplementation(
    (args: { where: { channelName: string } }) =>
      Promise.resolve({ id: `ch-${args.where.channelName}` })
  );
});

afterEach(() => {
  _resetHeartbeatStateForTesting();
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe("postHeartbeatHandler – interval validation (#6)", () => {
  it("returns 400 when the segment starts too far in the future", async () => {
    const res = await sendHeartbeat(
      "viewer-future",
      "futurechannel",
      30,
      new Date(Date.now() + 120_000).toISOString()
    );
    expect(res.status as jest.Mock).toHaveBeenCalledWith(400);
    expect(res.json as jest.Mock).toHaveBeenCalledWith({
      error: "Timestamp is too far in the future",
      code: "BAD_REQUEST",
    });
  });

  it("returns 400 for an out-of-range duration", async () => {
    const res = await sendHeartbeat(
      "viewer-baddur",
      "baddurchannel",
      3601,
      new Date(Date.now() - 60_000).toISOString()
    );
    expect(res.status as jest.Mock).toHaveBeenCalledWith(400);
    expect(res.json as jest.Mock).toHaveBeenCalledWith({
      error: "Invalid duration",
      code: "BAD_REQUEST",
    });
  });

  it("returns 200 ignored paused for a paused viewer", async () => {
    // postHeartbeatHandler resolves to void; assert on the res object passed in.
    const res = makeRes();
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-paused", collectionPaused: true },
        body: {
          channelName: "pausedchannel",
          duration: 30,
          timestamp: new Date(Date.now() - 60_000).toISOString(),
        },
      }),
      res
    );
    expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true, ignored: "paused" });
    // 不進 buffer：flush 後什麼都沒有
    expect(await flushHeartbeatBuffer()).toEqual([]);
  });

  it("returns 200 ignored stale for segments older than 24h", async () => {
    const res = await sendHeartbeat(
      "viewer-stale",
      "stalechannel",
      30,
      new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    );
    expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true, ignored: "stale" });
    expect(res.status as jest.Mock).not.toHaveBeenCalledWith(400);
  });

  it("clamps a duration that extends past now + slack instead of rejecting", async () => {
    // [base - 5s, base + 115s]：120s 區段超出 now + 60s slack，裁成 65s 後仍可寫入。
    // 時間戳對齊到整秒，避免毫秒抖動讓裁剪秒數少 1 秒。
    const base = Math.floor(Date.now() / 1000) * 1000;
    const ts = new Date(base - 5_000).toISOString();
    const res = await sendHeartbeat("viewer-clamp", "clampchannel", 120, ts);
    expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true });

    // flush 後應只寫入裁剪後的 65 秒（now + 60s - start = 65s）
    makeTxMock({ dedupKeys: [`viewer-clamp:ch-clampchannel:${ts}:120`] });
    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    expect(written[0]!.watchSeconds).toBe(65);
  });

  it("returns 503 when the buffer is full, without poisoning the dedup cache", async () => {
    const mockLogger = jest.requireMock("../../../utils/logger").logger;

    // Buffer max is 2 in this file: fill it, then the 3rd request gets 503.
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    const ts2 = new Date(Date.now() - 120_000).toISOString();
    const ts3 = new Date(Date.now() - 180_000).toISOString();
    await sendHeartbeat("viewer-bp1", "bpchannel1", 30, ts1);
    await sendHeartbeat("viewer-bp2", "bpchannel2", 30, ts2);

    const res3 = await sendHeartbeat("viewer-bp3", "bpchannel3", 30, ts3);
    expect(res3.status as jest.Mock).toHaveBeenCalledWith(503);
    expect(res3.json as jest.Mock).toHaveBeenCalledWith({
      error: "Heartbeat buffer is full, please retry later",
      code: "SERVICE_UNAVAILABLE",
    });
    expect(mockLogger.error).toHaveBeenCalledWith(
      "EXTENSION",
      expect.stringContaining("Heartbeat buffer 已滿")
    );

    // Drain the buffer, then retry the 3rd payload: it must succeed, not be
    // reported as deduped (the 503 must not have written its dedup key).
    makeTxMock({
      dedupKeys: [`viewer-bp1:ch-bpchannel1:${ts1}:30`, `viewer-bp2:ch-bpchannel2:${ts2}:30`],
    });
    await flushHeartbeatBuffer();

    const resRetry = await sendHeartbeat("viewer-bp3", "bpchannel3", 30, ts3);
    expect(resRetry.json as jest.Mock).toHaveBeenCalledWith({ success: true });
  });
});

describe("postHeartbeatHandler – clock skew correction", () => {
  const H8 = 8 * 60 * 60 * 1000;

  it("accepts a segment from a clock 8h fast and writes server-time start", async () => {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const rawTs = new Date(base - 60_000 + H8).toISOString();
    const sentAt = new Date(base + H8).toISOString();
    const res = await sendHeartbeat("viewer-fast", "fastchannel", 60, rawTs, sentAt);
    expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true });

    makeTxMock({ dedupKeys: [`viewer-fast:ch-fastchannel:${rawTs}:60`] });
    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    expect(written[0]!.watchSeconds).toBe(60);
    expect(Math.abs(written[0]!.heartbeatTimestamp.getTime() - (base - 60_000))).toBeLessThan(2000);
  });

  it("corrects a clock 8h slow so the UTC date is right", async () => {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const rawTs = new Date(base - 60_000 - H8).toISOString();
    const sentAt = new Date(base - H8).toISOString();
    const res = await sendHeartbeat("viewer-slow", "slowchannel", 60, rawTs, sentAt);
    expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true });

    makeTxMock({ dedupKeys: [`viewer-slow:ch-slowchannel:${rawTs}:60`] });
    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    const expectedDate = new Date(base - 60_000);
    expectedDate.setUTCHours(0, 0, 0, 0);
    expect(written[0]!.date.getTime()).toBe(expectedDate.getTime());
  });

  it("does not correct skew beyond 24h", async () => {
    const base = Date.now();
    const rawTs = new Date(base - 60_000 + 25 * 60 * 60 * 1000).toISOString();
    const sentAt = new Date(base + 25 * 60 * 60 * 1000).toISOString();
    const res = await sendHeartbeat("viewer-huge", "hugechannel", 60, rawTs, sentAt);
    expect(res.status as jest.Mock).toHaveBeenCalledWith(400);
  });

  it("leaves timestamps untouched below the correction threshold", async () => {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const rawTs = new Date(base - 60_000).toISOString();
    const sentAt = new Date(base + 5_000).toISOString(); // skew -5s，低於 10s 門檻
    const res = await sendHeartbeat("viewer-small", "smallchannel", 60, rawTs, sentAt);
    expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true });

    makeTxMock({ dedupKeys: [`viewer-small:ch-smallchannel:${rawTs}:60`] });
    const written = await flushHeartbeatBuffer();
    expect(written[0]!.heartbeatTimestamp.getTime()).toBe(base - 60_000);
  });

  it("dedups a resend with a different sentAt (key uses raw timestamp)", async () => {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const rawTs = new Date(base - 60_000 + H8).toISOString();
    await sendHeartbeat(
      "viewer-dedup",
      "dedupchannel",
      60,
      rawTs,
      new Date(base + H8).toISOString()
    );
    const res2 = await sendHeartbeat(
      "viewer-dedup",
      "dedupchannel",
      60,
      rawTs,
      new Date(base + 30_000 + H8).toISOString()
    );
    expect(res2.json as jest.Mock).toHaveBeenCalledWith({ success: true, deduped: true });
  });
});

describe("flushHeartbeatBuffer – viewer eligibility filter (#8)", () => {
  // 假 DB 的 dedup INSERT 依「實際送入的鍵」回傳（鍵有出現在 SQL 參數裡才回），
  // 不能寫死只回合格者的鍵——那樣刪掉資格過濾也會過，測試無鑑別力。
  // 資格查詢的五道 SQL 條件（暫停/匿名化/同意時刻/同意版本/每日開關）
  // 由真 DB 案例驗，假 DB 不執行 SQL、驗不了。
  it("drops segments of viewers the eligibility query does not return", async () => {
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    const ts2 = new Date(Date.now() - 120_000).toISOString();
    const okKey = `viewer-ok:ch-eligchannel1:${ts1}:60`;
    const pausedKey = `viewer-paused:ch-eligchannel2:${ts2}:60`;
    // 先確認兩段都真的進了 buffer，否則不合格那段沒送入也會假綠
    for (const [viewerId, channelName, ts] of [
      ["viewer-ok", "eligchannel1", ts1],
      ["viewer-paused", "eligchannel2", ts2],
    ] as const) {
      const res = await sendHeartbeat(viewerId, channelName, 60, ts);
      expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true });
    }

    // 只有 viewer-ok 合格；viewer-paused 在 flush 時被過濾掉
    const insertSqlTexts: string[] = [];
    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        const sqlText = JSON.stringify(args[0]);
        if (sqlText.includes("FROM viewers")) {
          return [{ id: "viewer-ok" }];
        }
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          insertSqlTexts.push(sqlText);
          return [okKey, pausedKey]
            .filter((key) => sqlText.includes(key))
            .map((dedupKey) => ({ dedupKey }));
        }
        return [];
      }),
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
    );

    const written = await flushHeartbeatBuffer();
    // 不合格區段連 dedup 明細都不能寫入；INSERT 誤用未過濾清單時在這裡抓到
    expect(insertSqlTexts.join("")).toContain(okKey);
    expect(insertSqlTexts.join("")).not.toContain(pausedKey);
    expect(written).toHaveLength(1);
    expect(written[0]!.viewerId).toBe("viewer-ok");
    expect(written[0]!.watchSeconds).toBe(60);
  });

  it("filters out viewers who opted out of collectDailyWatchTime", async () => {
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    const key = `viewer-no-watch:ch-eligchannel1:${ts1}:60`;
    const res = await sendHeartbeat("viewer-no-watch", "eligchannel1", 60, ts1);
    expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true });

    // 模擬該 viewer 的 collectDailyWatchTime = false：資格查詢回空。
    // dedup INSERT 仍依實際送入的鍵回傳，過濾失效時 written 會變 1。
    const insertSqlTexts: string[] = [];
    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        const sqlText = JSON.stringify(args[0]);
        if (sqlText.includes("FROM viewers")) {
          return [];
        }
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          insertSqlTexts.push(sqlText);
          return [key].filter((k) => sqlText.includes(k)).map((dedupKey) => ({ dedupKey }));
        }
        return [];
      }),
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
    );

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(0);
    // 全批不合格時連 dedup INSERT 都不能發（空清單 INSERT 在真 DB 會丟錯重排）
    expect(insertSqlTexts).toHaveLength(0);
    // 丟棄與失敗重排都回空陣列：再 flush 一次，丟棄的話不會再開交易
    expect(await flushHeartbeatBuffer()).toEqual([]);
    expect(prisma.$transaction as jest.Mock).toHaveBeenCalledTimes(1);
  });
});

describe("flushHeartbeatBuffer – collection bound filter", () => {
  // 界線 = max(consentedAt, collectionResumedAt, dailyWatchTimeResumedAt)
  // + 10 秒時鐘邊際；起點早於界線整段拒收，界線後正常收。
  // 假 DB 的 dedup INSERT 依「實際送入的鍵」回傳（鍵有出現在 SQL 參數裡才回），
  // 不能寫死只回界線後那段的鍵——那樣刪掉界線過濾也會過，測試無鑑別力。
  // 三欄界線全部填值（受測欄 -30 分鐘、另兩欄 -24 小時），順便驗證取最晚者：
  // 若實作改成固定優先序而非 max，至少一個案例會讓界線前區段漏進來。
  async function flushWithBound(
    boundRow: Record<string, unknown>,
    startOffsetsMs: [number, number] = [-3600_000, -60_000]
  ) {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const [rejectedStartMs, acceptedStartMs] = startOffsetsMs.map((offset) => base + offset) as [
      number,
      number,
    ];
    const rejectedTs = new Date(rejectedStartMs).toISOString();
    const acceptedTs = new Date(acceptedStartMs).toISOString();
    const rejectedKey = `viewer-bound:ch-boundchannel:${rejectedTs}:60`;
    const acceptedKey = `viewer-bound:ch-boundchannel:${acceptedTs}:60`;
    // 先確認兩段都真的進了 buffer，否則界線前那段沒送入也會假綠
    for (const ts of [rejectedTs, acceptedTs]) {
      const res = await sendHeartbeat("viewer-bound", "boundchannel", 60, ts);
      expect(res.json as jest.Mock).toHaveBeenCalledWith({ success: true });
    }
    const insertSqlTexts: string[] = [];
    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        const sqlText = JSON.stringify(args[0]);
        if (sqlText.includes("FROM viewers")) {
          // 資格查詢必須把三欄界線都取回，漏取一欄該條界線就失效
          expect(sqlText).toContain('SELECT id, \\"consentedAt\\", \\"collectionResumedAt\\"');
          expect(sqlText).toContain('AS \\"dailyWatchTimeResumedAt\\"');
          return [{ id: "viewer-bound", ...boundRow }];
        }
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          insertSqlTexts.push(sqlText);
          return [rejectedKey, acceptedKey]
            .filter((key) => sqlText.includes(key))
            .map((dedupKey) => ({ dedupKey }));
        }
        return [];
      }),
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
    );
    const written = await flushHeartbeatBuffer();
    // 界線前區段連 dedup 明細都不能寫入；INSERT 誤用未過濾清單時在這裡抓到
    expect(insertSqlTexts.join("")).toContain(acceptedKey);
    expect(insertSqlTexts.join("")).not.toContain(rejectedKey);
    return { written, acceptedStartMs };
  }

  // 聚合後長度恆為 1（同 viewer/channel/日合併），只驗長度擋不住漏段：
  // 漏段時秒數變 100（本檔每日上限）且時間戳變成界線前那段的起點，兩者都要驗。
  function expectOnlyAcceptedSegment(
    written: Awaited<ReturnType<typeof flushHeartbeatBuffer>>,
    acceptedStartMs: number
  ) {
    expect(written).toHaveLength(1);
    expect(written[0]!.watchSeconds).toBe(60);
    expect(written[0]!.heartbeatTimestamp.getTime()).toBe(acceptedStartMs);
  }

  it("drops segments starting before consentedAt, keeps later ones", async () => {
    const { written, acceptedStartMs } = await flushWithBound({
      consentedAt: new Date(Date.now() - 1800_000),
      collectionResumedAt: new Date(Date.now() - 86400_000),
      dailyWatchTimeResumedAt: new Date(Date.now() - 86400_000),
    });
    expectOnlyAcceptedSegment(written, acceptedStartMs);
  });

  it("drops segments starting before collectionResumedAt (pause backfill)", async () => {
    const { written, acceptedStartMs } = await flushWithBound({
      consentedAt: new Date(Date.now() - 86400_000),
      collectionResumedAt: new Date(Date.now() - 1800_000),
      dailyWatchTimeResumedAt: new Date(Date.now() - 86400_000),
    });
    expectOnlyAcceptedSegment(written, acceptedStartMs);
  });

  it("drops segments starting before dailyWatchTimeResumedAt", async () => {
    const { written, acceptedStartMs } = await flushWithBound({
      consentedAt: new Date(Date.now() - 86400_000),
      collectionResumedAt: new Date(Date.now() - 86400_000),
      dailyWatchTimeResumedAt: new Date(Date.now() - 1800_000),
    });
    expectOnlyAcceptedSegment(written, acceptedStartMs);
  });

  it("applies the 10s clock margin on top of the bound", async () => {
    // 界線在 -1800 秒：起點在界線後 9,999ms 仍拒收（邊際內），
    // 恰好界線後 10,000ms 收下。門檻寫字面值：靜態 import config 會早於
    // 檔頭 env 設定，弄壞本檔的小上限。
    const { written, acceptedStartMs } = await flushWithBound(
      {
        consentedAt: new Date(Date.now() - 86400_000),
        collectionResumedAt: new Date(Date.now() - 1800_000),
        dailyWatchTimeResumedAt: new Date(Date.now() - 86400_000),
      },
      [-1800_000 + 9_999, -1800_000 + 10_000]
    );
    expectOnlyAcceptedSegment(written, acceptedStartMs);
  });

  it("keeps all segments when bounds are null (legacy rows)", async () => {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const ts1 = new Date(base - 3600_000).toISOString();
    const ts2 = new Date(base - 60_000).toISOString();
    await sendHeartbeat("viewer-legacy", "legacychannel", 30, ts1);
    await sendHeartbeat("viewer-legacy", "legacychannel", 30, ts2);
    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        const sqlText = JSON.stringify(args[0]);
        if (sqlText.includes("FROM viewers")) {
          return [
            {
              id: "viewer-legacy",
              consentedAt: null,
              collectionResumedAt: null,
              dailyWatchTimeResumedAt: null,
            },
          ];
        }
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          return [
            { dedupKey: `viewer-legacy:ch-legacychannel:${ts1}:30` },
            { dedupKey: `viewer-legacy:ch-legacychannel:${ts2}:30` },
          ];
        }
        return [];
      }),
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
    );
    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    expect(written[0]!.watchSeconds).toBe(60);
  });
});

describe("flushHeartbeatBuffer – interval union clipping (#6)", () => {
  // 時間戳對齊到整秒，避免毫秒抖動讓重疊秒數少 1 秒。
  const secondAlignedBase = () => Math.floor(Date.now() / 1000) * 1000;

  it("counts only the non-overlapping part against existing dedup intervals", async () => {
    const base = secondAlignedBase();
    // Existing interval [base-300s, base-240s] (60s).
    const existingStart = new Date(base - 300_000);
    // seg1 [base-270s, base-210s]: overlaps existing by 30s → countable 30s.
    const ts1 = new Date(base - 270_000).toISOString();
    // seg2 [base-210s, base-150s]: no overlap → countable 60s.
    const ts2 = new Date(base - 210_000).toISOString();

    await sendHeartbeat("viewer-ov", "ovchannel", 60, ts1);
    await sendHeartbeat("viewer-ov", "ovchannel", 60, ts2);

    makeTxMock({
      dedupKeys: [`viewer-ov:ch-ovchannel:${ts1}:60`, `viewer-ov:ch-ovchannel:${ts2}:60`],
      overlapRows: [
        {
          viewerId: "viewer-ov",
          channelId: "ch-ovchannel",
          heartbeatTimestamp: existingStart,
          durationSeconds: 60,
        },
      ],
    });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    expect(written[0]!.watchSeconds).toBe(90);
  });

  it("clips overlapping segments within the same batch", async () => {
    const base = secondAlignedBase();
    // seg1 [base-120s, base-60s] (60s), seg2 [base-90s, base-30s] (60s, overlaps 30s).
    const ts1 = new Date(base - 120_000).toISOString();
    const ts2 = new Date(base - 90_000).toISOString();

    await sendHeartbeat("viewer-ov2", "ov2channel", 60, ts1);
    await sendHeartbeat("viewer-ov2", "ov2channel", 60, ts2);

    makeTxMock({
      dedupKeys: [`viewer-ov2:ch-ov2channel:${ts1}:60`, `viewer-ov2:ch-ov2channel:${ts2}:60`],
    });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    expect(written[0]!.watchSeconds).toBe(90);
  });
});

describe("flushHeartbeatBuffer – per-viewer daily cap (#6)", () => {
  it("caps a viewer's daily total across channels", async () => {
    // Cap is 100 in this file. Two 60s segments on different channels = 120s.
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    const ts2 = new Date(Date.now() - 120_000).toISOString();
    await sendHeartbeat("viewer-cap", "capchannel1", 60, ts1);
    await sendHeartbeat("viewer-cap", "capchannel2", 60, ts2);

    makeTxMock({
      dedupKeys: [`viewer-cap:ch-capchannel1:${ts1}:60`, `viewer-cap:ch-capchannel2:${ts2}:60`],
    });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(2);
    expect(written.map((w) => w.watchSeconds).sort((a, b) => a - b)).toEqual([40, 60]);
  });

  it("does not let a chat-source row compress the extension quota", async () => {
    // Existing daily row for ch-cap1 is source='chat' with 80s estimated.
    // The cap only counts measured seconds, so estimates take no quota:
    // 60 + 40 = 100.
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    const ts2 = new Date(Date.now() - 120_000).toISOString();
    await sendHeartbeat("viewer-capchat", "capchatchannel1", 60, ts1);
    await sendHeartbeat("viewer-capchat", "capchatchannel2", 60, ts2);

    makeTxMock({
      dedupKeys: [
        `viewer-capchat:ch-capchatchannel1:${ts1}:60`,
        `viewer-capchat:ch-capchatchannel2:${ts2}:60`,
      ],
      dailyRows: [
        {
          viewerId: "viewer-capchat",
          channelId: "ch-capchatchannel1",
          date: todayUtc,
          watchSeconds: 80,
          source: "chat",
        },
      ],
    });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(2);
    expect(written.map((w) => w.watchSeconds).sort((a, b) => a - b)).toEqual([40, 60]);
  });

  it("counts an extension-source row against the quota", async () => {
    // Existing daily row for ch-cap1 is source='extension' with 80s: only 20s
    // of quota remain, so the first segment is clipped to 20s and the second to 0.
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    const ts2 = new Date(Date.now() - 120_000).toISOString();
    await sendHeartbeat("viewer-capext", "capextchannel1", 60, ts1);
    await sendHeartbeat("viewer-capext", "capextchannel2", 60, ts2);

    makeTxMock({
      dedupKeys: [
        `viewer-capext:ch-capextchannel1:${ts1}:60`,
        `viewer-capext:ch-capextchannel2:${ts2}:60`,
      ],
      dailyRows: [
        {
          viewerId: "viewer-capext",
          channelId: "ch-capextchannel1",
          date: todayUtc,
          watchSeconds: 80,
          source: "extension",
        },
      ],
    });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    expect(written[0]!.watchSeconds).toBe(20);
  });

  it("does not let a message-source row compress the extension quota", async () => {
    // 'message' 列的 80s 是推算，上限只算實測、不佔額度：60 + 40 = 100。
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    const ts2 = new Date(Date.now() - 120_000).toISOString();
    await sendHeartbeat("viewer-capmsg", "capmsgchannel1", 60, ts1);
    await sendHeartbeat("viewer-capmsg", "capmsgchannel2", 60, ts2);

    makeTxMock({
      dedupKeys: [
        `viewer-capmsg:ch-capmsgchannel1:${ts1}:60`,
        `viewer-capmsg:ch-capmsgchannel2:${ts2}:60`,
      ],
      dailyRows: [
        {
          viewerId: "viewer-capmsg",
          channelId: "ch-capmsgchannel1",
          date: todayUtc,
          watchSeconds: 80,
          source: "message",
        },
      ],
    });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(2);
    expect(written.map((w) => w.watchSeconds).sort((a, b) => a - b)).toEqual([40, 60]);
  });

  it("keeps estimated seconds in the daily upsert and credits lifetime only the effective delta", async () => {
    // 實測只累加 measured 欄、推算保留，有效值取較大；
    // lifetime 只加有效值變化量，不是原始秒數。
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    await sendHeartbeat("viewer-delta", "deltachannel1", 60, ts1);

    const txMock = makeTxMock({
      dedupKeys: [`viewer-delta:ch-deltachannel1:${ts1}:60`],
      dailyRows: [
        {
          viewerId: "viewer-delta",
          channelId: "ch-deltachannel1",
          date: todayUtc,
          watchSeconds: 3600,
          source: "message",
        },
      ],
      // 實測 60s 小於推算 3600s：有效值不變，lifetime 增量 0。
      dailyDeltaRows: [
        {
          viewerId: "viewer-delta",
          channelId: "ch-deltachannel1",
          date: todayUtc,
          oldWatchSeconds: 3600,
          newWatchSeconds: 3600,
        },
      ],
    });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    expect(written[0]!.watchSeconds).toBe(60);

    // daily upsert 拆欄：measured 累加、estimated 保留、有效值取較大
    const dailyCteCall = txMock.$queryRaw.mock.calls.find(([sql]) =>
      JSON.stringify(sql).includes("INSERT INTO viewer_channel_daily_stats")
    );
    expect(dailyCteCall).toBeDefined();
    const dailySql = JSON.stringify(dailyCteCall![0]);
    expect(dailySql).toContain("measuredWatchSeconds");
    expect(dailySql).toContain("estimatedWatchSeconds");
    expect(dailySql).toContain("GREATEST");

    // 有效值不變：lifetime 增量 0，且不再有負差下修 summary 的路徑
    const allSql = txMock.$executeRaw.mock.calls.map(([sql]) => JSON.stringify(sql));
    expect(allSql.some((x) => x.includes("UPDATE viewer_channel_summary"))).toBe(false);
  });

  it("credits lifetime the positive daily delta, not the raw pending seconds", async () => {
    // daily 有效值從 119s 變成 12300s，
    // lifetime 分鐘增量 = floor(12300/60) - floor(119/60) = 205 - 1 = 204。
    // 204 與 ROUND/floor(變化量/60)=203、退回原始秒數的 1 都不同，
    // 能唯一證明走的是 floor 差路徑。
    const todayUtc = new Date();
    todayUtc.setUTCHours(0, 0, 0, 0);
    const ts1 = new Date(Date.now() - 60_000).toISOString();
    await sendHeartbeat("viewer-delta2", "delta2channel1", 60, ts1);

    const txMock = makeTxMock({
      dedupKeys: [`viewer-delta2:ch-delta2channel1:${ts1}:60`],
      dailyRows: [
        {
          viewerId: "viewer-delta2",
          channelId: "ch-delta2channel1",
          date: todayUtc,
          watchSeconds: 10,
          source: "extension",
        },
      ],
      dailyDeltaRows: [
        {
          viewerId: "viewer-delta2",
          channelId: "ch-delta2channel1",
          date: todayUtc,
          oldWatchSeconds: 119,
          newWatchSeconds: 12300,
        },
      ],
    });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);

    const lifetimeCall = txMock.$executeRaw.mock.calls.find(([sql]) =>
      JSON.stringify(sql).includes("viewer_channel_lifetime_stats")
    );
    expect(lifetimeCall).toBeDefined();
    expect(collectNumericParams(lifetimeCall)).toContain(204);
  });
});

describe("flushHeartbeatBuffer – poison batch bisect (#6)", () => {
  it("isolates and drops a poison row after repeated failures, keeping the good rows", async () => {
    const mockLogger = jest.requireMock("../../../utils/logger").logger;
    const tsGood = new Date(Date.now() - 60_000).toISOString();
    const tsPoison = new Date(Date.now() - 120_000).toISOString();
    const goodKey = `viewer-good:ch-goodchannel:${tsGood}:30`;

    await sendHeartbeat("viewer-good", "goodchannel", 30, tsGood);
    await sendHeartbeat("viewer-poison", "poisonchannel", 30, tsPoison);

    // The tx fails while the poison row is in the batch (detected via the
    // dedup key in the query args), and succeeds otherwise.
    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        if (JSON.stringify(args).includes("viewer-poison")) {
          // 毒丸必須帶資料類錯誤碼（P2003 外鍵違反），
          // 新的 isDataError 才會認定丟棄；沒有 code 的 plain Error 是 transient。
          const fkError = new Error("insert violates foreign key") as Error & {
            code: string;
          };
          fkError.code = "P2003";
          throw fkError;
        }
        const sqlText = JSON.stringify(args[0]);
        // flush 時的 viewer 資格查詢
        if (sqlText.includes("FROM viewers")) {
          return [{ id: "viewer-good" }];
        }
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          return [{ dedupKey: goodKey }];
        }
        return [];
      }),
    };
    let txCalls = 0;
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => {
        txCalls += 1;
        // First 6 tx attempts fail (5 direct flushes + the bisect's full-batch
        // retry); later attempts run the callback.
        if (txCalls <= 6) {
          throw new Error("tx boom");
        }
        return cb(txMock);
      }
    );

    // 5 consecutive failures: the 5th triggers the bisect.
    let written: Awaited<ReturnType<typeof flushHeartbeatBuffer>> = [];
    for (let i = 0; i < 5; i++) {
      written = await flushHeartbeatBuffer();
    }

    expect(written).toHaveLength(1);
    expect(written[0]!.viewerId).toBe("viewer-good");
    expect(written[0]!.watchSeconds).toBe(30);
    expect(mockLogger.error).toHaveBeenCalledWith("EXTENSION", expect.stringContaining("毒丸資料"));
    // 只記筆數 + errorCode + 截短 hash，不能出現 viewer/channel 原文。
    const poisonLog = (mockLogger.error as jest.Mock).mock.calls.find(
      ([, msg]) => typeof msg === "string" && msg.includes("毒丸資料")
    )?.[1] as string;
    expect(poisonLog).toContain("丟棄 1 筆");
    expect(poisonLog).toContain("P2003×1");
    expect(poisonLog).toMatch(/樣本 hash：[0-9a-f]{12}）/);
    expect(poisonLog).not.toContain("viewer-poison");
    expect(poisonLog).not.toContain("poisonchannel");
    // The poison row was dropped, so the buffer is empty afterwards.
    expect(await flushHeartbeatBuffer()).toEqual([]);
  });

  it("requeues (does not drop) a transient single-row failure (M5)", async () => {
    const mockLogger = jest.requireMock("../../../utils/logger").logger;
    const tsGood = new Date(Date.now() - 60_000).toISOString();
    const tsTransient = new Date(Date.now() - 120_000).toISOString();
    const goodKey = `viewer-good:ch-goodchannel:${tsGood}:30`;

    await sendHeartbeat("viewer-good", "goodchannel", 30, tsGood);
    await sendHeartbeat("viewer-transient", "transientchannel", 30, tsTransient);

    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        if (JSON.stringify(args).includes("viewer-transient")) {
          // 沒有 code 的 plain Error：新分類器視為 transient，絕對不丟棄。
          throw new Error("connection reset");
        }
        const sqlText = JSON.stringify(args[0]);
        if (sqlText.includes("FROM viewers")) {
          return [{ id: "viewer-good" }];
        }
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          return [{ dedupKey: goodKey }];
        }
        return [];
      }),
    };
    let txCalls = 0;
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => {
        txCalls += 1;
        if (txCalls <= 6) {
          throw new Error("tx boom");
        }
        return cb(txMock);
      }
    );

    let written: Awaited<ReturnType<typeof flushHeartbeatBuffer>> = [];
    for (let i = 0; i < 5; i++) {
      written = await flushHeartbeatBuffer();
    }

    expect(written).toHaveLength(1);
    expect(written[0]!.viewerId).toBe("viewer-good");
    expect(mockLogger.error).not.toHaveBeenCalledWith(
      "EXTENSION",
      expect.stringContaining("毒丸資料")
    );
    // transient 項目被重排而非丟棄：下一次 flush 會再試一次（新的 $transaction）。
    const callsAfterBisect = txCalls;
    await flushHeartbeatBuffer();
    expect(txCalls).toBeGreaterThan(callsAfterBisect);
  });

  it("aborts the bisect early on infrastructure errors (M5)", async () => {
    const tsA = new Date(Date.now() - 60_000).toISOString();
    const tsB = new Date(Date.now() - 120_000).toISOString();

    await sendHeartbeat("viewer-a", "achannel", 30, tsA);
    await sendHeartbeat("viewer-b", "bchannel", 30, tsB);

    const infraError = new Error("Can't reach database server") as Error & {
      code: string;
    };
    infraError.code = "P1001";
    let txCalls = 0;
    (prisma.$transaction as jest.Mock).mockImplementation(async () => {
      txCalls += 1;
      throw infraError;
    });

    for (let i = 0; i < 5; i++) {
      await flushHeartbeatBuffer();
    }

    // flush 1–4：各 1 個 tx。flush 5：direct 1 個 + bisect 整批 1 個後提早中止
    // （不再拆成單筆），共 2 個。合計 6 個，不是舊寫法的 4 + 4 = 8 個。
    expect(txCalls).toBe(6);
    // 兩筆都還在 buffer：下一次 flush 會再試（新的 $transaction）。
    const callsAfter = txCalls;
    await flushHeartbeatBuffer();
    expect(txCalls).toBeGreaterThan(callsAfter);
  });

  it("keeps the failure counter (and backoff) during an outage (M5)", async () => {
    const tsA = new Date(Date.now() - 60_000).toISOString();
    const tsB = new Date(Date.now() - 120_000).toISOString();

    await sendHeartbeat("viewer-a", "achannel", 30, tsA);
    await sendHeartbeat("viewer-b", "bchannel", 30, tsB);

    let txCalls = 0;
    (prisma.$transaction as jest.Mock).mockImplementation(async () => {
      txCalls += 1;
      throw new Error("tx boom");
    });

    for (let i = 0; i < 6; i++) {
      await flushHeartbeatBuffer();
    }

    // flush 1–4：各 1 個 tx。flush 5：direct 1 + bisect 3（整批 + 2 單筆）= 4。
    // flush 6：written 為 0 且 failed 不為空 → 計數器不重置，照樣 bisect = 4。
    // 合計 12。若重置了，flush 6 只會花 1 個 tx（合計 9）。
    expect(txCalls).toBe(12);
  });

  it("drops entries older than 24h on the normal requeue path (M5)", async () => {
    const mockLogger = jest.requireMock("../../../utils/logger").logger;
    const ts = new Date(Date.now() - 60_000).toISOString();

    await sendHeartbeat("viewer-old", "oldchannel", 30, ts);

    (prisma.$transaction as jest.Mock).mockRejectedValue(new Error("tx boom"));

    await flushHeartbeatBuffer(); // 第 1 次失敗（< 5 次）：一般整批重排
    // 25 小時後：backstop 讓下一次重排直接丟棄，不再重試。
    jest.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    await flushHeartbeatBuffer();
    expect(mockLogger.error).toHaveBeenCalledWith(
      "EXTENSION",
      expect.stringContaining("超過 24 小時")
    );
    // 樣本改截短 hash，不寫 dedupKey 原文（viewer/channel）。
    const dropLog = (mockLogger.error as jest.Mock).mock.calls.find(
      ([, msg]) => typeof msg === "string" && msg.includes("超過 24 小時")
    )?.[1] as string;
    expect(dropLog).toMatch(/樣本 hash：[0-9a-f]{12}）/);
    expect(dropLog).not.toContain("viewer-old");
    expect(dropLog).not.toContain("oldchannel");
    // buffer 已空：再 flush 不會再發新的 $transaction。
    const callsAfterDrop = (prisma.$transaction as jest.Mock).mock.calls.length;
    await flushHeartbeatBuffer();
    expect((prisma.$transaction as jest.Mock).mock.calls.length).toBe(callsAfterDrop);
  });
});

// lastWatchedAt 是實際觀看結束時間（起點 + 計入秒數），
// 不是伺服器收到請求的時間；requeue backstop 改看 receivedAt。
describe("heartbeat lastWatchedAt uses the actual watch end (BM N6)", () => {
  it("sets lastWatchedAt to startMs + countableDuration, not server time", async () => {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const start = base - 2 * 60 * 60 * 1000; // 2 小時前開始的 pending 區段
    const ts = new Date(start).toISOString();

    await sendHeartbeat("viewer-lw", "lwchannel", 1800, ts);
    const txMock = makeTxMock({ dedupKeys: [`viewer-lw:ch-lwchannel:${ts}:1800`] });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    expect(written[0]!.lastWatchedAt.getTime()).toBe(start + 1800 * 1000);

    // lifetime upsert 帶的也是觀看結束時間
    const lifetimeCall = (txMock.$executeRaw as jest.Mock).mock.calls.find(([sql]) =>
      JSON.stringify(sql).includes("viewer_channel_lifetime_stats")
    );
    expect(lifetimeCall).toBeDefined();
    expect(JSON.stringify(lifetimeCall![0])).toContain(new Date(start + 1800 * 1000).toISOString());
    expect(JSON.stringify(lifetimeCall![0])).not.toContain(new Date(base).toISOString());
  });

  it("uses the future-clipped duration for lastWatchedAt", async () => {
    const base = Math.floor(Date.now() / 1000) * 1000;
    const start = base - 10_000; // 10 秒前開始，卻宣稱 600 秒 → 未來部分被裁剪
    const ts = new Date(start).toISOString();

    await sendHeartbeat("viewer-fc", "fcchannel", 600, ts);
    makeTxMock({ dedupKeys: [`viewer-fc:ch-fcchannel:${ts}:600`] });

    const written = await flushHeartbeatBuffer();
    expect(written).toHaveLength(1);
    const end = written[0]!.lastWatchedAt.getTime();
    expect(end).toBeLessThan(start + 600 * 1000);
    expect(end).toBe(start + written[0]!.watchSeconds * 1000);
  });

  it("keeps the 24h requeue backstop on receive time, not on lastWatchedAt", async () => {
    const mockLogger = jest.requireMock("../../../utils/logger").logger;
    // 23 小時前的區段：觀看結束時間已接近 24h 窗口，但才剛收到
    const ts = new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString();

    await sendHeartbeat("viewer-rq", "rqchannel", 60, ts);
    (prisma.$transaction as jest.Mock).mockRejectedValue(new Error("tx boom"));

    await flushHeartbeatBuffer();
    // 2 小時後：lastWatchedAt 已超過 24h，但 receivedAt 只過了 2h，不能丟
    jest.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    await flushHeartbeatBuffer();
    expect(mockLogger.error).not.toHaveBeenCalledWith(
      "EXTENSION",
      expect.stringContaining("超過 24 小時")
    );
    const callsBefore = (prisma.$transaction as jest.Mock).mock.calls.length;
    await flushHeartbeatBuffer();
    expect((prisma.$transaction as jest.Mock).mock.calls.length).toBeGreaterThan(callsBefore);
  });
});

describe("heartbeat shutdown drain (round 5 AH)", () => {
  it("returns 503 when shutdown starts during channel lookup, before dedup/buffer writes", async () => {
    const ts = new Date(Date.now() - 60_000).toISOString();
    let resolveChannel!: (value: { id: string }) => void;
    (prisma.channel.findFirst as jest.Mock).mockImplementation(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveChannel = resolve;
        })
    );

    const res = makeRes();
    const handlerPromise = postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-shutdown" },
        body: { channelName: "shutdownchannel", duration: 30, timestamp: ts },
      }),
      res
    );
    stopAcceptingHeartbeats();
    resolveChannel({ id: "ch-shutdownchannel" });
    await handlerPromise;

    expect(res.status as jest.Mock).toHaveBeenCalledWith(503);
    expect(await drainHeartbeatsForShutdown(1000)).toEqual({ dropped: 0 });
  });

  it("drains buffered heartbeats on shutdown", async () => {
    const ts = new Date(Date.now() - 60_000).toISOString();
    await sendHeartbeat("viewer-drain", "drainchannel", 30, ts);
    makeTxMock({ dedupKeys: [`viewer-drain:ch-drainchannel:${ts}:30`] });

    expect(await drainHeartbeatsForShutdown(1000)).toEqual({ dropped: 0 });
  });

  it("stops after one no-progress flush failure and reports dropped count", async () => {
    const ts = new Date(Date.now() - 60_000).toISOString();
    await sendHeartbeat("viewer-drain-fail", "drainfailchannel", 30, ts);
    (prisma.$transaction as jest.Mock).mockRejectedValue(new Error("tx boom"));

    expect(await drainHeartbeatsForShutdown(1000)).toEqual({ dropped: 1 });
    expect((prisma.$transaction as jest.Mock).mock.calls).toHaveLength(1);
  });
});
