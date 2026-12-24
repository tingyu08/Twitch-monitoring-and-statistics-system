import { fireEvent, render, screen } from "@testing-library/react";

import { ChannelVideosSection } from "../ChannelVideosSection";

const mockGetVideos = jest.fn();
const mockGetClips = jest.fn();

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: {
    getChannelVideos: (...args: unknown[]) => mockGetVideos(...args),
    getChannelClips: (...args: unknown[]) => mockGetClips(...args),
  },
}));

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
  useLocale: () => "en",
}));

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ alt }: { alt: string }) => <span>{alt}</span>,
}));

const video = {
  twitchVideoId: "v1",
  url: "https://twitch.tv/videos/v1",
  title: "My VOD",
  thumbnailUrl: null,
  duration: "1h",
  publishedAt: "2026-03-10T00:00:00.000Z",
  viewCount: 10,
};

// 第 6 輪審查 CF：影片/剪輯載入失敗要顯示錯誤與重試，且失敗不寫 loadedDataRef
describe("ChannelVideosSection", () => {
  beforeEach(() => {
    mockGetVideos.mockReset();
    mockGetClips.mockReset();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("shows error and retry instead of empty state when videos fail, then reloads", async () => {
    mockGetVideos.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ data: [video] });

    render(<ChannelVideosSection channelId="ch1" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("streamer.pages.videos.loadFailed");
    expect(screen.queryByText("streamer.pages.videos.noVideos")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));

    expect(await screen.findByText("My VOD")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockGetVideos).toHaveBeenCalledTimes(2);
  });

  it("scopes the error to the failed tab and refetches it when switching back", async () => {
    mockGetVideos.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ data: [] });
    mockGetClips.mockResolvedValueOnce({ data: [] });

    render(<ChannelVideosSection channelId="ch1" />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clips" }));
    expect(await screen.findByText("streamer.pages.videos.noClips")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "VODs" }));
    expect(await screen.findByText("streamer.pages.videos.noVideos")).toBeInTheDocument();
    expect(mockGetVideos).toHaveBeenCalledTimes(2);
  });

  // 第 6 輪審查 CL：切分頁時舊請求還在飛，新分頁仍要自己抓，舊結果不能蓋掉新分頁
  it("fetches the new tab while the previous request is still in flight", async () => {
    let resolveVideos!: (value: { data: (typeof video)[] }) => void;
    mockGetVideos.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveVideos = resolve;
      })
    );
    mockGetClips.mockResolvedValueOnce({
      data: [
        {
          twitchClipId: "c1",
          url: "https://clips.twitch.tv/c1",
          title: "My Clip",
          thumbnailUrl: null,
          duration: 12,
          createdAt: "2026-03-10T00:00:00.000Z",
          viewCount: 5,
        },
      ],
    });

    render(<ChannelVideosSection channelId="ch1" />);
    expect(mockGetVideos).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Clips" }));
    expect(await screen.findByText("My Clip")).toBeInTheDocument();
    expect(mockGetClips).toHaveBeenCalledTimes(1);

    // The stale VOD response lands late; it must not disturb the clips tab.
    resolveVideos({ data: [video] });
    await Promise.resolve();
    expect(screen.getByText("My Clip")).toBeInTheDocument();
    expect(screen.queryByText("streamer.pages.videos.noClips")).not.toBeInTheDocument();

    // Switching back refetches VODs (the stale response was discarded, not cached).
    mockGetVideos.mockResolvedValueOnce({ data: [video] });
    fireEvent.click(screen.getByRole("button", { name: "VODs" }));
    expect(await screen.findByText("My VOD")).toBeInTheDocument();
    expect(mockGetVideos).toHaveBeenCalledTimes(2);
  });
  // MB：vods 已載入→切 clips 請求未回→切回 vods，骨架須消失且不重抓
  it("clears loading when switching back to an already loaded tab mid-flight", async () => {
    mockGetVideos.mockResolvedValueOnce({ data: [video] });
    let resolveClips!: (value: { data: never[] }) => void;
    mockGetClips.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveClips = resolve;
      })
    );

    render(<ChannelVideosSection channelId="ch1" />);
    expect(await screen.findByText("My VOD")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clips" }));
    fireEvent.click(screen.getByRole("button", { name: "VODs" }));

    expect(await screen.findByText("My VOD")).toBeInTheDocument();
    expect(mockGetVideos).toHaveBeenCalledTimes(1);
    resolveClips({ data: [] });
  });
});
