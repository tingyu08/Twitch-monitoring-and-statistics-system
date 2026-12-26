/**
 * redirectToLogin 本體測試：只是轉呼叫 startLoginRedirect 並回傳
 * 是否已導向，false 時呼叫端要提示。以前逐檔覆蓋基準為 0。
 */
import { startLoginRedirect } from "@/lib/api/auth";

import { redirectToLogin } from "../navigation";

jest.mock("@/lib/api/auth", () => ({
  startLoginRedirect: jest.fn(),
}));

const mockStart = startLoginRedirect as jest.MockedFunction<typeof startLoginRedirect>;

describe("redirectToLogin", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("導向成功回 true", async () => {
    mockStart.mockResolvedValue(true);
    await expect(redirectToLogin()).resolves.toBe(true);
    expect(mockStart).toHaveBeenCalledTimes(1);
  });

  it("補撤銷未完成回 false（呼叫端據此提示）", async () => {
    mockStart.mockResolvedValue(false);
    await expect(redirectToLogin()).resolves.toBe(false);
  });
});
