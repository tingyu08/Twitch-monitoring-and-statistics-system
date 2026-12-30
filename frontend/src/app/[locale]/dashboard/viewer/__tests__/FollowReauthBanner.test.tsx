import { fireEvent, render, screen } from "@testing-library/react";

import { startLoginRedirect } from "@/lib/api/auth";

import { FollowReauthBanner } from "../FollowReauthBanner";

jest.mock("@/lib/api/auth", () => ({
  startLoginRedirect: jest.fn(),
}));

describe("FollowReauthBanner", () => {
  it("授權失效時說明清單停止同步，並以不登出的方式重新授權", () => {
    render(<FollowReauthBanner grantedScopes={[]} />);

    const banner = screen.getByRole("alert");
    expect(banner).toHaveTextContent("streamer.reauthorizeTitle");
    expect(banner).toHaveTextContent("viewer.followReauthDescription");
    fireEvent.click(screen.getByRole("button", { name: "streamer.reauthorizeButton" }));
    // 一般觀眾登入會先清登入 cookie，取消授權就被登出，與文案相反
    expect(startLoginRedirect).toHaveBeenCalledWith("viewerReauth");
  });

  it.each<[string, string[] | null | undefined]>([
    ["有觀眾權限", ["user:read:follows"]],
    ["未知", null],
    ["缺欄位", undefined],
  ])("%s時不顯示", (_name, grantedScopes) => {
    const { container } = render(<FollowReauthBanner grantedScopes={grantedScopes} />);
    expect(container).toBeEmptyDOMElement();
  });
});
