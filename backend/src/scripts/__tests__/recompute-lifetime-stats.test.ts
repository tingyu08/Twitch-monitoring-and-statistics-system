/**
 * YG（YB 殘餘）：完整重算腳本 exit code 對映。
 * 以前 runLifetimeStatsUpdate 吞例外、逾時也 exit 0，操作者無從
 * 分辨是否補完；現在 completed=0、其餘 outcome=1、缺旗標=2。
 */

jest.mock("../../db/prisma", () => ({
  prisma: { $disconnect: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../jobs/update-lifetime-stats.job", () => ({
  runLifetimeStatsUpdate: jest.fn(),
}));

import { prisma } from "../../db/prisma";
import { runLifetimeStatsUpdate } from "../../jobs/update-lifetime-stats.job";
import { main } from "../recompute-lifetime-stats";

const runMock = runLifetimeStatsUpdate as jest.Mock;
const disconnectMock = prisma.$disconnect as jest.Mock;

describe("recompute-lifetime-stats main (review-r6-YG)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("缺確認旗標回 2 且不執行重算、不連 DB (YG)", async () => {
    await expect(main(["node", "recompute-lifetime-stats.js"])).resolves.toBe(2);
    expect(runMock).not.toHaveBeenCalled();
    expect(disconnectMock).not.toHaveBeenCalled();
  });

  it.each([
    ["completed", 0],
    ["incomplete", 1],
    ["failed", 1],
    ["skipped", 1],
  ])("outcome=%s 對映 exit code %i 且以 fullUpdate=true 執行 (YG)", async (outcome, code) => {
    runMock.mockResolvedValue({ outcome, processed: 10, pairFailed: 0 });

    await expect(main(["node", "x", "--confirm-full-recompute"])).resolves.toBe(code);
    expect(runMock).toHaveBeenCalledWith(true);
    expect(disconnectMock).toHaveBeenCalledTimes(1);
  });

  it("job 拋錯仍 disconnect 並往上拋給入口設 exit code (YG)", async () => {
    runMock.mockRejectedValue(new Error("boom"));

    await expect(main(["node", "x", "--confirm-full-recompute"])).rejects.toThrow("boom");
    expect(disconnectMock).toHaveBeenCalledTimes(1);
  });
});
