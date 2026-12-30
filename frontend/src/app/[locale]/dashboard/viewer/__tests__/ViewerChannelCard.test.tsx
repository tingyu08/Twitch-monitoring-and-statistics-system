import { fireEvent, render, screen } from "@testing-library/react";

import { ViewerChannelCard } from "../ViewerChannelCard";

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    // eslint-disable-next-line @next/next/no-img-element -- 測試 mock next/image 本體
    <img {...props} alt={props.alt || ""} />
  ),
}));

describe("ViewerChannelCard", () => {
  const onOpen = jest.fn();
  const t = (key: string) => key;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("opens the channel on card click and does not bubble watch-now link clicks", () => {
    const { container } = render(
      <ViewerChannelCard
        channel={{
          id: "channel-1",
          channelName: "demochannel",
          displayName: "Demo Channel",
          avatarUrl: "",
          category: "Action",
          isLive: true,
          viewerCount: 12,
          streamStartedAt: "2026-03-16T01:00:00.000Z",
          followedAt: "2026-03-01T00:00:00.000Z",
          tags: [],
          lastWatched: "2026-03-15T00:00:00.000Z",
          totalWatchMinutes: 120,
          messageCount: 8,
          isExternal: false,
        }}
        t={t}
        onOpen={onOpen}
      />
    );

    // LIVE 徽章/時長/category 裸淺色字淺底約 1.4-2.3:1；
    // 深色側 alpha/400 階在卡片 hover（white/15 疊 purple-900）
    // 僅 2.2-3.6:1，改 solid 200 階（hover 卡 4.7-5.4:1）
    expect(screen.getByText("LIVE")).toHaveClass(
      "text-red-700",
      "dark:text-red-200",
      "bg-red-100",
      "dark:bg-red-500/20"
    );
    expect(screen.getByText("LIVE")).not.toHaveClass("text-red-400");
    expect(screen.getByText("viewer.streamDuration")).toHaveClass(
      "text-red-700",
      "dark:text-red-200"
    );
    expect(screen.getByText(/Action/)).toHaveClass("text-purple-700", "dark:text-purple-200");
    expect(screen.getByText("@demochannel")).toHaveClass("text-purple-700", "dark:text-purple-200");
    expect(screen.getByRole("link", { name: "viewer.watchNow" })).toHaveClass(
      "text-purple-700",
      "dark:text-purple-200"
    );
    expect(screen.getByText("stats.watchHours")).toHaveClass("text-blue-800", "dark:text-blue-200");
    expect(screen.getByText("stats.messageCount")).toHaveClass(
      "text-green-800",
      "dark:text-green-300"
    );
    expect(screen.getByText("viewer.lastWatched").parentElement?.parentElement).toHaveClass(
      "text-purple-700",
      "dark:text-purple-200"
    );

    fireEvent.click(container.querySelector('[role="button"]') as HTMLElement);
    expect(onOpen).toHaveBeenCalledWith("channel-1");

    onOpen.mockClear();
    fireEvent.click(screen.getByRole("link", { name: "viewer.watchNow" }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("ignores non-activation keys", () => {
    const { container } = render(
      <ViewerChannelCard
        channel={{
          id: "channel-2",
          channelName: "quietchannel",
          displayName: "Quiet Channel",
          avatarUrl: "",
          category: "",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          followedAt: null,
          tags: [],
          lastWatched: null,
          totalWatchMinutes: 0,
          messageCount: 0,
          isExternal: false,
        }}
        t={t}
        onOpen={onOpen}
      />
    );

    fireEvent.keyDown(container.querySelector('[role="button"]') as HTMLElement, { key: "Escape" });

    expect(onOpen).not.toHaveBeenCalled();
  });

  // 實際尺寸由 e2e/viewer-stats.spec.ts 驗證，這裡鎖必要條件
  it("長頻道名換行，不擠窄頭像也不超出卡片", () => {
    const displayName = "W".repeat(25);
    const channelName = "w".repeat(25);
    render(
      <ViewerChannelCard
        channel={{
          id: "channel-4",
          channelName,
          displayName,
          avatarUrl: "",
          category: "",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          followedAt: null,
          tags: [],
          lastWatched: null,
          totalWatchMinutes: 0,
          messageCount: 0,
          isExternal: false,
        }}
        t={t}
        onOpen={onOpen}
      />
    );
    expect(screen.getByAltText(displayName).parentElement).toHaveClass("shrink-0");
    const heading = screen.getByText(displayName);
    expect(heading).toHaveClass("wrap-anywhere");
    expect(heading.parentElement).toHaveClass("min-w-0");
    // WebKit 只靠 wrap-anywhere 不會把 @名稱縮到比整串窄，須 min-w-0
    const handle = screen.getByText(`@${channelName}`);
    expect(handle).toHaveClass("min-w-0", "wrap-anywhere");
    expect(handle.childNodes).toHaveLength(1);
  });

  it("followedAt 以本地日期顯示、不切 UTC 字串（UQ）", () => {
    const followedAt = "2026-03-01T18:00:00.000Z";
    const local = new Date(followedAt);
    const pad = (n: number) => String(n).padStart(2, "0");
    const expected = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`;
    render(
      <ViewerChannelCard
        channel={{
          id: "channel-3",
          channelName: "demochannel",
          displayName: "Demo Channel",
          avatarUrl: "",
          category: "",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          followedAt,
          tags: [],
          lastWatched: "2026-03-15T00:00:00.000Z",
          totalWatchMinutes: 0,
          messageCount: 0,
          isExternal: false,
        }}
        t={t}
        onOpen={onOpen}
      />
    );
    expect(screen.getByText(expected)).toBeInTheDocument();
    // lastWatched 為日統計值，維持原日期
    expect(screen.getByText("2026-03-15")).toBeInTheDocument();
  });
});
