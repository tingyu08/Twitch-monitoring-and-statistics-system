/**
 * token-management.init.ts 單元測試
 *
 * 第 6 輪審查 DJ N1：initializeTokenManagement（死碼的刷新失敗回調）已移除，
 * 只剩 admin 統計查詢。
 */

jest.mock("../twurple-auth.service", () => ({
  twurpleAuthService: {
    setOnTokenFailure: jest.fn(),
    getStatus: jest.fn().mockReturnValue({ userProviderCount: 3 }),
    getActiveUserIds: jest.fn().mockReturnValue(["u1", "u2"]),
  },
}));

jest.mock("../token-validation.service", () => ({
  tokenValidationService: {
    getTokenStats: jest.fn().mockResolvedValue({ active: 10, expired: 2 }),
  },
}));

import { twurpleAuthService } from "../twurple-auth.service";
import * as tokenManagement from "../token-management.init";

describe("token-management.init (DJ N1)", () => {
  it("no longer exports the dead initializeTokenManagement / failure callback", () => {
    expect("initializeTokenManagement" in tokenManagement).toBe(false);
    expect(twurpleAuthService.setOnTokenFailure).not.toHaveBeenCalled();
  });
});

describe("getTokenManagementStatus", () => {
  it("returns auth provider count, token stats, and active user IDs", async () => {
    const status = await tokenManagement.getTokenManagementStatus();
    expect(status.authProviderCount).toBe(3);
    expect(status.tokenStats).toEqual({ active: 10, expired: 2 });
    expect(status.activeUserIds).toEqual(["u1", "u2"]);
  });
});
