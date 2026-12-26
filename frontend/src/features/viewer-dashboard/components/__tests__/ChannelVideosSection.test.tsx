import { fireEvent, render, screen } from "@testing-library/react";

import { ChannelVideosSection } from "../ChannelVideosSection";
import { claimAlertSlot } from "@/lib/alertSlot";

const mockGetVideos = jest.fn();
const mockGetClips = jest.fn();

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: {
    getChannelVideos: (...args: unknown[]) => mockGetVideos(...args),
    getChannelClips: (...args: unknown[]) => mockGetClips(...args),
  },
}));

// ABB：locale 可切換，驗證日期有帶 locale、viewCount 千分位沒帶
let mockLocale = "zh-TW";

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
  useLocale: () => mockLocale,
}));

// ABB：mock 暴露 src/sizes/fill/className，縮圖替換與版面 props 改壞會紅
jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ fill, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { fill?: boolean }) => (
    // eslint-disable-next-line @next/next/no-img-element -- 測試 mock next/image 本體
    <img {...props} data-fill={fill ? "true" : undefined} alt={props.alt || ""} />
  ),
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
    mockLocale = "zh-TW";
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

  // ACN：錯誤納入 alert 槽位（一般 claim），同波已有持有者
  // （如 chunk 錯誤卡）時只顯示不播報，避免雙播
  it("does not announce when another alert already holds the slot", async () => {
    mockGetVideos.mockRejectedValueOnce(new Error("boom"));

    const { unmount } = render(
      <>
        <div ref={claimAlertSlot}>圖表錯誤</div>
        <ChannelVideosSection channelId="ch1" />
      </>
    );

    expect(await screen.findByText("streamer.pages.videos.loadFailed")).toBeInTheDocument();
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("圖表錯誤");
    unmount();
  });

  it("scopes the error to the failed tab and refetches it when switching back", async () => {
    mockGetVideos.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ data: [] });
    mockGetClips.mockResolvedValueOnce({ data: [] });

    render(<ChannelVideosSection channelId="ch1" />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "streamer.pages.videos.clips" }));
    expect(await screen.findByText("streamer.pages.videos.noClips")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "streamer.pages.videos.vods" }));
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

    fireEvent.click(screen.getByRole("button", { name: "streamer.pages.videos.clips" }));
    expect(await screen.findByText("My Clip")).toBeInTheDocument();
    expect(mockGetClips).toHaveBeenCalledTimes(1);

    // The stale VOD response lands late; it must not disturb the clips tab.
    resolveVideos({ data: [video] });
    await Promise.resolve();
    expect(screen.getByText("My Clip")).toBeInTheDocument();
    expect(screen.queryByText("streamer.pages.videos.noClips")).not.toBeInTheDocument();

    // Switching back refetches VODs (the stale response was discarded, not cached).
    mockGetVideos.mockResolvedValueOnce({ data: [video] });
    fireEvent.click(screen.getByRole("button", { name: "streamer.pages.videos.vods" }));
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

    fireEvent.click(screen.getByRole("button", { name: "streamer.pages.videos.clips" }));
    fireEvent.click(screen.getByRole("button", { name: "streamer.pages.videos.vods" }));

    expect(await screen.findByText("My VOD")).toBeInTheDocument();
    expect(mockGetVideos).toHaveBeenCalledTimes(1);
    resolveClips({ data: [] });
  });

  // ABB：拆 VideoCard/ClipCard 前補卡片欄位配對特徵測試
  it("renders VOD cards in order with paired fields and thumbnail size substitution", async () => {
    mockGetVideos.mockResolvedValueOnce({
      data: [
        {
          ...video,
          twitchVideoId: "v2",
          url: "https://twitch.tv/videos/v2",
          title: "Second VOD",
          thumbnailUrl: "https://static-cdn.jtvnw.net/cf_vods/v2-%{width}x%{height}.jpg",
          duration: "2h3m",
          publishedAt: "2026-03-11T12:00:00.000Z",
          viewCount: 12345,
        },
        video,
      ],
    });

    render(<ChannelVideosSection channelId="ch1" />);

    const links = await screen.findAllByRole("link");
    expect(links).toHaveLength(2);
    // 未排序輸入不重排
    expect(links[0]).toHaveAttribute("href", "https://twitch.tv/videos/v2");
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    expect(links[0]).toHaveTextContent("Second VOD");
    expect(links[0]).toHaveTextContent("2h3m");
    expect(links[0]).toHaveTextContent(
      new Date("2026-03-11T12:00:00.000Z").toLocaleDateString("zh-TW")
    );
    expect(links[0]).toHaveTextContent("12,345");
    const img = screen.getByRole("img", { name: "Second VOD" });
    expect(img).toHaveAttribute("src", "https://static-cdn.jtvnw.net/cf_vods/v2-320x180.jpg");
    expect(img).toHaveAttribute("data-fill", "true");
    expect(img).toHaveAttribute(
      "sizes",
      "(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
    );
    // null 縮圖顯示 noThumbnail 文案、不渲染 img
    expect(links[1]).toHaveTextContent("streamer.pages.videos.noThumbnail");
    expect(screen.queryByRole("img", { name: "My VOD" })).not.toBeInTheDocument();
    expect(mockGetVideos).toHaveBeenCalledWith("ch1", 1, 6);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
      "streamer.pages.videos.latestVods"
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it("renders clip cards with rounded duration and unsubstituted thumbnail URL", async () => {
    mockLocale = "de-DE";
    mockGetVideos.mockResolvedValueOnce({ data: [] });
    mockGetClips.mockResolvedValueOnce({
      data: [
        {
          twitchClipId: "c1",
          url: "https://clips.twitch.tv/c1",
          title: "Clip One",
          thumbnailUrl: "https://clips-media-assets2.twitch.tv/c1-%{width}.jpg",
          duration: 29.6,
          createdAt: "2026-03-10T12:00:00.000Z",
          viewCount: 12345,
        },
        {
          twitchClipId: "c2",
          url: "https://clips.twitch.tv/c2",
          title: "Clip Two",
          thumbnailUrl: null,
          duration: 12.4,
          createdAt: "2026-03-09T12:00:00.000Z",
          viewCount: 5,
        },
      ],
    });

    render(<ChannelVideosSection channelId="ch1" />);
    expect(await screen.findByText("streamer.pages.videos.noVideos")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "streamer.pages.videos.clips" }));

    const links = await screen.findAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveTextContent("30s");
    expect(links[1]).toHaveTextContent("12s");
    // 日期帶 locale（de-DE），viewCount 千分位不帶（仍是 12,345 不是 12.345）
    expect(links[0]).toHaveTextContent(
      new Date("2026-03-10T12:00:00.000Z").toLocaleDateString("de-DE")
    );
    expect(links[0]).toHaveTextContent("12,345");
    // clips 縮圖 URL 原樣、不做 %{width} 替換
    expect(screen.getByRole("img", { name: "Clip One" })).toHaveAttribute(
      "src",
      "https://clips-media-assets2.twitch.tv/c1-%{width}.jpg"
    );
    expect(links[1]).toHaveTextContent("streamer.pages.videos.noThumbnail");
    expect(mockGetClips).toHaveBeenCalledWith("ch1", 1, 6);
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
      "streamer.pages.videos.topClips"
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it("shows three loading skeletons while the first fetch is pending", async () => {
    let resolveVideos!: (value: { data: (typeof video)[] }) => void;
    mockGetVideos.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveVideos = resolve;
      })
    );

    const { container } = render(<ChannelVideosSection channelId="ch1" />);
    expect(container.querySelectorAll(".animate-pulse")).toHaveLength(3);

    resolveVideos({ data: [] });
    expect(await screen.findByText("streamer.pages.videos.noVideos")).toBeInTheDocument();
    expect(container.querySelectorAll(".animate-pulse")).toHaveLength(0);
  });

  // ABO：分頁鈕選取狀態以 aria-pressed 表達（比照 streamer 影片頁 AAG），
  // 不只靠顏色；兩鈕 pressed 隨選取翻轉。
  it("marks the selected tab with aria-pressed and flips it on switch (ABO)", async () => {
    mockGetVideos.mockResolvedValueOnce({ data: [] });
    mockGetClips.mockResolvedValueOnce({ data: [] });

    render(<ChannelVideosSection channelId="ch1" />);
    const vods = screen.getByRole("button", { name: "streamer.pages.videos.vods" });
    const clips = screen.getByRole("button", { name: "streamer.pages.videos.clips" });
    expect(vods).toHaveAttribute("aria-pressed", "true");
    expect(clips).toHaveAttribute("aria-pressed", "false");
    expect(await screen.findByText("streamer.pages.videos.noVideos")).toBeInTheDocument();

    fireEvent.click(clips);
    expect(clips).toHaveAttribute("aria-pressed", "true");
    expect(vods).toHaveAttribute("aria-pressed", "false");
    expect(await screen.findByText("streamer.pages.videos.noClips")).toBeInTheDocument();
  });

  // ADJ：守衛放行壞日期字串，卡片印 "-" 不印 Invalid Date，好卡照常
  it("shows dash instead of Invalid Date for a bad publishedAt", async () => {
    mockGetVideos.mockResolvedValueOnce({
      data: [
        { ...video, twitchVideoId: "bad", title: "Bad Date VOD", publishedAt: "not-a-date" },
        video,
      ],
    });

    const { container } = render(<ChannelVideosSection channelId="ch1" />);

    expect(await screen.findByText("Bad Date VOD")).toBeInTheDocument();
    expect(screen.getByText("My VOD")).toBeInTheDocument();
    expect(container.textContent).not.toContain("Invalid Date");
    expect(screen.getByText("-")).toBeInTheDocument();
  });
});
