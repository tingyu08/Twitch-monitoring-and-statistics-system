/**
 * ScopeUpgradeBanner 測試
 * 缺實況主 scope 才顯示升級橫幅；未知（null/undefined）與已授權
 * 完整時不顯示；按下按鈕以 mode=streamer 重新授權。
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
    fireEvent.click(getByRole("button", { name: "scopeUpgradeButton" }));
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
