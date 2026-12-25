/**
 * YG（YB 殘餘）：完整重算腳本 exit code 對映。
 * 以前 runLifetimeStatsUpdate 吞例外、逾時也 exit 0，操作者無從
 * 分辨是否補完；現在 completed=0、其餘 outcome=1、缺旗標=2。
 */

// ZA：main() 以動態 import 載入 prisma/job，jest 帶 --experimental-vm-modules
// 時動態 import 走 ESM registry，只註冊 jest.mock 會掃到未轉譯的真檔 TS 而
// 拋 Unexpected import statement in CJS module。比照 server.test.ts 雙重註冊、
// 共用同一組 mock fn；不靜態 import 被 mock 模組，避免 factory 在 const
// 初始化前執行。
const runMock = jest.fn();
const disconnectMock = jest.fn().mockResolvedValue(undefined);
const mockPrismaModule = () => ({
  prisma: { $disconnect: (...args: unknown[]) => disconnectMock(...args) },
});
const mockJobModule = () => ({
  runLifetimeStatsUpdate: (...args: unknown[]) => runMock(...args),
});
jest.mock("../../db/prisma", () => mockPrismaModule());
jest.mock("../../jobs/update-lifetime-stats.job", () => mockJobModule());
if (typeof (jest as any).unstable_mockModule === "function") {
  (jest as any).unstable_mockModule("../../db/prisma", mockPrismaModule);
  (jest as any).unstable_mockModule("../../jobs/update-lifetime-stats.job", mockJobModule);
}

import { main } from "../recompute-lifetime-stats";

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
