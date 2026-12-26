import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DashboardHeader } from "../DashboardHeader";

const mockPush = jest.fn();
const mockPrefetch = jest.fn();
const mockLogout = jest.fn();
const mockUseAuthSession = jest.fn();
const mockUseLocale = jest.fn(() => "en");
const mockUsePathname = jest.fn(() => "/en/dashboard/viewer");

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, prefetch: mockPrefetch }),
  usePathname: () => mockUsePathname(),
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => mockUseLocale(),
}));

jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => mockUseAuthSession(),
}));

jest.mock("@/features/theme", () => ({
  ThemeToggle: function ThemeToggle() {
    return <div>ThemeToggle</div>;
  },
}));

jest.mock(
  "@/components/LocaleSwitcher",
  () =>
    function LocaleSwitcher() {
      return <div>LocaleSwitcher</div>;
    }
);

describe("DashboardHeader", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseAuthSession.mockReturnValue({
      user: { displayName: "Demo User" },
      logout: mockLogout,
    });
    mockUseLocale.mockReturnValue("en");
    mockUsePathname.mockReturnValue("/en/dashboard/viewer");
  });

  it("renders desktop viewer state and only navigates to inactive role", async () => {
    const user = userEvent.setup();
    render(<DashboardHeader variant="viewer" />);

    expect(screen.getByText("VIEWER DASHBOARD")).toBeInTheDocument();
    expect(screen.getByText("LocaleSwitcher")).toBeInTheDocument();
    expect(screen.getByText("ThemeToggle")).toBeInTheDocument();

    await user.hover(screen.getByRole("button", { name: "viewer.roleViewer" }));
    await user.hover(screen.getByRole("button", { name: "viewer.roleStreamer" }));
    await user.click(screen.getByRole("button", { name: "viewer.roleViewer" }));
    await user.click(screen.getByRole("button", { name: "viewer.roleStreamer" }));

    expect(mockPrefetch).toHaveBeenNthCalledWith(1, "/en/dashboard/viewer");
    expect(mockPrefetch).toHaveBeenNthCalledWith(2, "/en/dashboard/streamer");
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith("/en/dashboard/streamer");
  });

  it("uses the default viewer variant when no prop is provided", () => {
    mockUsePathname.mockReturnValue("/en/dashboard/streamer");

    render(<DashboardHeader />);

    expect(screen.getByText("STREAMER DASHBOARD")).toBeInTheDocument();
  });

  it("allows desktop switch back to viewer from streamer", async () => {
    const user = userEvent.setup();
    mockUsePathname.mockReturnValue("/en/dashboard/streamer");

    render(<DashboardHeader variant="streamer" />);

    await user.click(screen.getByRole("button", { name: "viewer.roleViewer" }));

    expect(mockPush).toHaveBeenCalledWith("/en/dashboard/viewer");
  });

  it("derives streamer state from pathname and shows mobile navigation", async () => {
    const user = userEvent.setup();
    mockUsePathname.mockReturnValue("/en/dashboard/streamer");

    render(<DashboardHeader variant="streamer" />);

    expect(screen.getByText("STREAMER DASHBOARD")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "common.openMenu" }));

    expect(screen.getByText("nav.switchRole")).toBeInTheDocument();
    expect(screen.getByText("nav.appearance")).toBeInTheDocument();
    // ACM：alpha 標籤深色僅約 2.9-3.1:1、current badge 白字 on
    // purple-500 4.12:1，改 solid 階與 bg-purple-600
    expect(screen.getByText("nav.switchRole")).toHaveClass(
      "text-purple-700",
      "dark:text-purple-300"
    );
    expect(screen.getByText("STREAMER DASHBOARD")).toHaveClass(
      "text-purple-900",
      "dark:text-purple-300"
    );
    expect(screen.getByText("nav.current")).toHaveClass("bg-purple-600", "text-white");
    expect(screen.getByRole("button", { name: /nav\.viewerDashboard/ })).toHaveClass(
      "dark:text-purple-300"
    );
    expect(screen.queryByText("nav.settings")).not.toBeInTheDocument();
    expect(screen.getByText("common.logout")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "nav.viewerDashboard" }));
    expect(mockPush).toHaveBeenCalledWith("/en/dashboard/viewer");
  });

  it("shows viewer-only mobile settings and closes menu after logout", async () => {
    const user = userEvent.setup();
    mockLogout.mockResolvedValue(undefined);
    render(<DashboardHeader variant="viewer" />);

    await user.click(screen.getByRole("button", { name: "common.openMenu" }));
    await user.click(screen.getByText("nav.settings"));
    expect(mockPush).toHaveBeenCalledWith("/en/dashboard/viewer/settings");

    await user.click(screen.getByRole("button", { name: "common.openMenu" }));

    await user.click(screen.getAllByText("common.logout")[0]);

    expect(mockLogout).toHaveBeenCalled();
    expect(screen.queryByText("nav.switchRole")).not.toBeInTheDocument();
  });

  it("navigates to streamer dashboard from viewer mobile menu", async () => {
    const user = userEvent.setup();
    render(<DashboardHeader variant="viewer" />);

    await user.click(screen.getByRole("button", { name: "common.openMenu" }));
    await user.hover(screen.getByRole("button", { name: "nav.streamerDashboard" }));
    await user.click(screen.getByRole("button", { name: "nav.streamerDashboard" }));

    expect(mockPrefetch).toHaveBeenCalledWith("/en/dashboard/streamer");
    expect(mockPush).toHaveBeenCalledWith("/en/dashboard/streamer");
    expect(screen.queryByText("nav.switchRole")).not.toBeInTheDocument();
  });

  // 第 6 輪審查 AAG：手機選單揭露狀態、桌面角色鈕目前狀態
  it("exposes mobile menu expanded state and current role (AAG)", async () => {
    const user = userEvent.setup();
    render(<DashboardHeader variant="viewer" />);

    expect(screen.getByRole("button", { name: "viewer.roleViewer" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getByRole("button", { name: "viewer.roleStreamer" })).not.toHaveAttribute(
      "aria-current"
    );

    const menuButton = screen.getByRole("button", { name: "common.openMenu" });
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    await user.click(menuButton);
    expect(menuButton).toHaveAttribute("aria-expanded", "true");
    const controlsId = menuButton.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(document.getElementById(controlsId!)).toContainElement(
      screen.getByText("nav.switchRole")
    );
    await user.click(menuButton);
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
  });
});
