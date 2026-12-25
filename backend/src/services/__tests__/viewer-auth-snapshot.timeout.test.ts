/**
 * ZW：getViewerTokenVersion 逾時必須包在 cache factory 內。
 * 用真 cacheManager（只 mock prisma）鎖兩件事：DB 卡死 5 秒
 * reject、下一次呼叫重新查詢（pending 不黏住 key）。若逾時
 * 移到 getOrSetWithTags 外層，第二次呼叫會合併到卡死的
 * pending、findUnique 不會再被呼叫，本測試轉紅。
 */

jest.mock("../../db/prisma", () => ({
  prisma: {
    viewer: { findUnique: jest.fn() },
  },
}));

import {
  getViewerTokenVersion,
  invalidateViewerAuthSnapshot,
} from "../viewer-auth-snapshot.service";
import { prisma } from "../../db/prisma";

const mockFindUnique = prisma.viewer.findUnique as jest.Mock;

describe("getViewerTokenVersion timeout (ZW)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("DB 卡死 5 秒 reject，pending 清除後下次呼叫重新查詢", async () => {
    const viewerId = "zw-timeout-viewer";
    invalidateViewerAuthSnapshot(viewerId);
    mockFindUnique
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce({ tokenVersion: 3 });

    const pending = getViewerTokenVersion(viewerId);
    const assertion = expect(pending).rejects.toThrow("getViewerTokenVersion timed out");
    await jest.advanceTimersByTimeAsync(5_000);
    await assertion;

    // DB 恢復：pending 已清除，重新查 DB 而非合併卡死的 fill
    await expect(getViewerTokenVersion(viewerId)).resolves.toBe(3);
    expect(mockFindUnique).toHaveBeenCalledTimes(2);
  });
});
