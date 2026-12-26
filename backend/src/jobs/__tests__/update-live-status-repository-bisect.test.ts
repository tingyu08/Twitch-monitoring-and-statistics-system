/**
 * AEK（rescore-2 #20b）：狀態寫入整批一句 UPDATE，毒丸列二分隔離
 */
jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    channel: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../utils/memory-monitor", () => ({
  memoryMonitor: { isOverLimit: jest.fn().mockReturnValue(false) },
}));

jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));

import { prisma } from "../../db/prisma";
import { updateChannelsWithChanges } from "../update-live-status.repository";
import type { ChangedChannelUpdate } from "../update-live-status.types";

function changedUpdate(twitchId: string): ChangedChannelUpdate {
  return {
    channelId: `ch-${twitchId}`,
    channelName: twitchId,
    twitchId,
    wasLive: false,
    isLive: true,
    firstCheck: false,
    previousStartedAt: null,
    viewerCount: 10,
    title: "Title",
    gameName: "Game",
    startedAt: new Date("2026-12-26T00:00:00.000Z"),
  };
}

describe("updateChannelsWithChanges bisect (AEK)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("writes a whole API batch in one statement when all rows are valid", async () => {
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(100);
    const updates = Array.from({ length: 100 }, (_, i) => changedUpdate(`tw-${i}`));

    const result = await updateChannelsWithChanges(updates, [], [], new Set(), new Date());

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(result.successCount).toBe(100);
    expect(result.failCount).toBe(0);
    expect(result.succeededTwitchIds.size).toBe(100);
  });

  it("bisects to isolate one poison row; the other 99 still succeed", async () => {
    (prisma.$executeRaw as jest.Mock).mockImplementation(async (query: { values: unknown[] }) => {
      if (query.values.includes("tw-bad")) {
        throw new Error("invalid byte sequence");
      }
      return 1;
    });
    const updates = [
      ...Array.from({ length: 99 }, (_, i) => changedUpdate(`tw-${i}`)),
      changedUpdate("tw-bad"),
    ];

    const result = await updateChannelsWithChanges(updates, [], [], new Set(), new Date());

    expect(result.successCount).toBe(99);
    expect(result.failCount).toBe(1);
    expect(result.succeededTwitchIds.size).toBe(99);
    expect(result.succeededTwitchIds.has("tw-bad")).toBe(false);
  });

  it("does not bisect infrastructure errors (whole batch fails once)", async () => {
    const infraError = Object.assign(new Error("connection lost"), { code: "P1001" });
    (prisma.$executeRaw as jest.Mock).mockRejectedValue(infraError);
    const updates = Array.from({ length: 10 }, (_, i) => changedUpdate(`tw-${i}`));

    const result = await updateChannelsWithChanges(updates, [], [], new Set(), new Date());

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(result.successCount).toBe(0);
    expect(result.failCount).toBe(10);
  });
});
