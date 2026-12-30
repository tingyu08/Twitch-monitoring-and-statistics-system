/**
 * ScopeUpgradeBanner 測試
 * 缺實況主 scope 才顯示升級橫幅、沒有可用 token 時改顯示授權失效；
 * 未知（null/undefined）與已授權完整時不顯示；按下按鈕以
 * mode=streamer 重新授權。
 */
import { fireEvent, render } from "@testing-library/react";

import { startLoginRedirect } from "@/lib/api/auth";
import { TWITCH_STREAMER_SCOPES, TWITCH_VIEWER_SCOPES } from "@/lib/auth/twitch-scopes";

import { ScopeUpgradeBanner } from "../ScopeUpgradeBanner";

jest.mock("@/lib/api/auth", () => ({
  startLoginRedirect: jest.fn(),
}));

describe("ScopeUpgradeBanner", () => {
  beforeEach(() => {
    jest.mocked(startLoginRedirect).mockClear();
  });

  it("shows the banner and starts streamer re-auth when scopes are missing", () => {
    const { getByRole } = render(<ScopeUpgradeBanner grantedScopes={TWITCH_VIEWER_SCOPES} />);
    expect(getByRole("alert")).toHaveTextContent("scopeUpgradeTitle");
    fireEvent.click(getByRole("button", { name: "scopeUpgradeButton" }));
    expect(startLoginRedirect).toHaveBeenCalledWith("streamer");
  });

  // 空陣列表示 token 已失效：要給入口，也不可說成只有觀眾權限
  it("explains the lost authorization and starts re-auth when no token is usable", () => {
    const { getByRole } = render(<ScopeUpgradeBanner grantedScopes={[]} />);
    expect(getByRole("alert")).toHaveTextContent("reauthorizeTitle");
    expect(getByRole("alert")).toHaveTextContent("reauthorizeDescription");
    expect(getByRole("alert")).not.toHaveTextContent("scopeUpgrade");
    fireEvent.click(getByRole("button", { name: "reauthorizeButton" }));
    expect(startLoginRedirect).toHaveBeenCalledWith("streamer");
  });

  it("hides the banner when granted scopes are unknown", () => {
    expect(render(<ScopeUpgradeBanner grantedScopes={null} />).queryByRole("alert")).toBeNull();
    expect(
      render(<ScopeUpgradeBanner grantedScopes={undefined} />).queryByRole("alert")
    ).toBeNull();
  });

  it("hides the banner when streamer scopes are already granted", () => {
    const { queryByRole } = render(
      <ScopeUpgradeBanner grantedScopes={[...TWITCH_VIEWER_SCOPES, ...TWITCH_STREAMER_SCOPES]} />
    );
    expect(queryByRole("alert")).toBeNull();
  });
});
