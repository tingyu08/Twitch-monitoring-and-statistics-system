import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import VideosPage from "../page";
import zhMessages from "../../../../../../../messages/zh-TW.json";

const mockGetStreamerVideos = jest.fn();
const mockGetStreamerClips = jest.fn();
const mockMessages = zhMessages as Record<string, unknown>;

// 第 6 輪審查 AAQ：翻譯 mock 驗 namespace 存在於 zh-TW.json（子元件
// 拆分後寫錯 namespace 不再假綠），帶 values 時一併輸出（頁碼可斷言）。
jest.mock("next-intl", () => ({
  useTranslations: (namespace?: string) => {
    let current: unknown = mockMessages;
    for (const part of (namespace ?? "").split(".").filter(Boolean)) {
      current = (current as Record<string, unknown> | undefined)?.[part];
      if (current == null) throw new Error(`unknown i18n namespace: ${namespace}`);
    }
    return (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${Object.values(values).join(",")}` : key;
  },
  // 第 6 輪審查 NZ：LO 讓 VideosPage 用 useLocale，mock 未補導致
  // frontend 全套測試 1 失敗、CI 會擋
  useLocale: () => "zh-TW",
}));

jest.mock("next/image", () => ({
  __esModule: true,
  // AAQ：fill 不剝掉、改以 data-fill 暴露，搬移漏 fill 會紅
  default: ({ fill, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { fill?: boolean }) => (
    // eslint-disable-next-line @next/next/no-img-element -- 測試 mock next/image 本體
    <img {...props} data-fill={fill ? "true" : undefined} alt={props.alt || ""} />
  ),
}));

jest.mock("@/lib/api/streamer", () => ({
  getStreamerVideos: (...args: unknown[]) => mockGetStreamerVideos(...args),
  getStreamerClips: (...args: unknown[]) => mockGetStreamerClips(...args),
}));

// ACQ：頁面經 StreamerAuthGate 讀 auth。session 物件須穩定 ref
// （每 render 新物件會讓 gate effect 無限 setState）；預設 streamer，
// ACQ 案例改寫 mockSession 模擬 authUnknown/未登入後再解析。
const mockStreamerSession = {
  user: { role: "streamer", streamerId: "s1", twitchUserId: "1", displayName: "S" },
  loading: false,
  authUnknown: false,
  logout: jest.fn(),
};
let mockSession: typeof mockStreamerSession | Record<string, unknown> = mockStreamerSession;
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => mockSession,
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

beforeEach(() => {
  mockSession = mockStreamerSession;
});

function makeVideo(overrides: Record<string, unknown> = {}) {
  return {
    id: "v1",
    twitchVideoId: "vid-1",
    title: "First VOD",
    description: null,
    url: "https://www.twitch.tv/videos/1",
    thumbnailUrl: "https://example.com/thumb1.jpg",
    viewCount: 12345,
    duration: "1h2m3s",
    language: "zh",
    type: "archive",
    // UTC 中午避開時區差（AAQ 辯論）
    createdAt: "2026-03-01T12:00:00.000Z",
    publishedAt: "2026-03-01T12:00:00.000Z",
    ...overrides,
  };
}

function makeClip(overrides: Record<string, unknown> = {}) {
  return {
    id: "c1",
    twitchClipId: "clip-1",
    creatorName: "clipper1",
    title: "Great Clip",
    url: "https://clips.twitch.tv/clip1",
    embedUrl: null,
    thumbnailUrl: "https://example.com/clip1.jpg",
    viewCount: 9876,
    // 29.6 分得出 Math.round 與 floor（AAQ 辯論）
    duration: 29.6,
    createdAt: "2026-03-01T12:00:00.000Z",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 第 6 輪審查 EM：請求失敗不得留下 unhandled rejection。
// VB：失敗顯示錯誤與重試、不再冒充空狀態；重試成功後恢復清單。
describe("VideosPage error handling (EM/VB)", () => {
  beforeEach(() => {
    mockGetStreamerVideos.mockReset();
    mockGetStreamerClips.mockReset();
  });

  it("shows load error with retry instead of empty state when requests reject", async () => {
    mockGetStreamerVideos.mockRejectedValueOnce(new Error("sync failed"));
    mockGetStreamerVideos.mockResolvedValue({ data: [], totalPages: 1 });
    mockGetStreamerClips.mockRejectedValue(new Error("sync failed"));

    render(<VideosPage />);

    expect(await screen.findByText("loadFailed")).toBeInTheDocument();
    // ZZ：唯一 main 含 h1
    expect(screen.getByRole("main")).toContainElement(
      screen.getByRole("heading", { level: 1, name: "videosLibrary" })
    );
    expect(screen.queryByText(/noVideos/)).not.toBeInTheDocument();
    expect(screen.queryByText("loadingVideos")).not.toBeInTheDocument();

    await userEvent.click(screen.getByText("retry"));

    expect(await screen.findByText(/noVideos/)).toBeInTheDocument();
    expect(screen.queryByText("loadFailed")).not.toBeInTheDocument();

    await userEvent.click(screen.getByText("topClips"));

    await waitFor(() => expect(mockGetStreamerClips).toHaveBeenCalledWith(1));
    expect(await screen.findByText("loadFailed")).toBeInTheDocument();
    expect(screen.queryByText("noClips")).not.toBeInTheDocument();
    expect(screen.queryByText("loadingClips")).not.toBeInTheDocument();
  });

  // ACT：錯誤 banner 文字 span 走 alert 槽位；重試再失敗只
  // 重掛文字重播、重試鈕焦點不掉。拿掉計數 key 即紅（同節點）。
  it("重試再失敗重掛錯誤文字播報且重試鈕不失焦 (ACT)", async () => {
    mockGetStreamerVideos.mockRejectedValue(new Error("down"));
    mockGetStreamerClips.mockResolvedValue({ data: [], totalPages: 1 });
    render(<VideosPage />);
    const first = await screen.findByRole("alert");
    expect(first).toHaveTextContent("loadFailed");
    const retryButton = screen.getByText("retry");

    await userEvent.click(retryButton);
    await waitFor(() => expect(screen.getByRole("alert")).not.toBe(first));
    expect(document.activeElement).toBe(retryButton);
  });

  // ACT：切 tab 先清目標 tab 舊錯誤，重抓未完成時無 alert，
  // 失敗後才播報（不播舊錯誤、成功不誤播、失敗不連播兩次）。
  it("切 tab 重抓未完成時不播舊錯誤，失敗後才播報 (ACT)", async () => {
    mockGetStreamerVideos.mockResolvedValue({ data: [], totalPages: 1 });
    const clipsFetch = deferred<{ data: never[]; totalPages: number }>();
    let clipsCall = 0;
    mockGetStreamerClips.mockImplementation(() => {
      clipsCall += 1;
      return clipsCall === 1 ? Promise.reject(new Error("down")) : clipsFetch.promise;
    });
    render(<VideosPage />);
    await screen.findByText(/noVideos/);

    await userEvent.click(screen.getByText("topClips"));
    expect(await screen.findByRole("alert")).toHaveTextContent("loadFailed");

    await userEvent.click(screen.getByText("latestVods"));
    await screen.findByText(/noVideos/);
    await userEvent.click(screen.getByText("topClips"));
    // 重抓掛起中：舊錯誤已清、無 alert
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("loadFailed")).not.toBeInTheDocument();

    await act(async () => {
      clipsFetch.reject(new Error("down"));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("loadFailed");
  });

  // 第 6 輪審查 AAG：分頁鈕選取狀態隨切換更新
  it("exposes tab pressed state that follows switching (AAG)", async () => {
    mockGetStreamerVideos.mockResolvedValue({ data: [], totalPages: 1 });
    mockGetStreamerClips.mockResolvedValue({ data: [], totalPages: 1 });
    render(<VideosPage />);

    const vods = screen.getByRole("button", { name: "latestVods" });
    const clips = screen.getByRole("button", { name: "topClips" });
    expect(vods).toHaveAttribute("aria-pressed", "true");
    expect(clips).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(clips);
    expect(clips).toHaveAttribute("aria-pressed", "true");
    expect(vods).toHaveAttribute("aria-pressed", "false");
  });
});

// 第 6 輪審查 AAQ：拆分前特徵測試（原清單全空陣列，卡片/分頁零覆蓋）
describe("VideosPage cards and pagination (AAQ characterization)", () => {
  beforeEach(() => {
    mockGetStreamerVideos.mockReset();
    mockGetStreamerClips.mockReset();
  });

  it("renders video cards with duration, views, localized date and external link", async () => {
    mockGetStreamerVideos.mockResolvedValue({ data: [makeVideo()], totalPages: 3 });
    mockGetStreamerClips.mockResolvedValue({ data: [], totalPages: 1 });
    render(<VideosPage />);

    expect(await screen.findByText("First VOD")).toBeInTheDocument();
    expect(screen.getByText("1h2m3s")).toBeInTheDocument();
    expect(screen.getByText(/12,345/)).toBeInTheDocument();
    expect(
      screen.getByText(new Date("2026-03-01T12:00:00.000Z").toLocaleDateString("zh-TW"))
    ).toBeInTheDocument();

    const link = screen.getByRole("link", { name: /First VOD/ });
    expect(link).toHaveAttribute("href", "https://www.twitch.tv/videos/1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link.closest("div")).toHaveClass("theme-card");

    const thumbnail = screen.getByRole("img", { name: "First VOD" });
    expect(thumbnail).toHaveAttribute("src", "https://example.com/thumb1.jpg");
    expect(thumbnail).toHaveAttribute("data-fill", "true");
  });

  it("paginates videos with disabled boundaries and page label", async () => {
    mockGetStreamerVideos.mockImplementation(async (page: number) => ({
      data: [makeVideo({ id: `v${page}`, twitchVideoId: `vid-${page}`, title: `VOD ${page}` })],
      totalPages: 3,
    }));
    mockGetStreamerClips.mockResolvedValue({ data: [], totalPages: 1 });
    render(<VideosPage />);

    expect(await screen.findByText("VOD 1")).toBeInTheDocument();
    expect(screen.getByText("page:1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "previous" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "next" })).not.toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "next" }));
    expect(await screen.findByText("VOD 2")).toBeInTheDocument();
    expect(screen.getByText("page:2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "previous" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "next" })).not.toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "next" }));
    expect(await screen.findByText("VOD 3")).toBeInTheDocument();
    expect(screen.getByText("page:3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "next" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "previous" }));
    expect(await screen.findByText("VOD 2")).toBeInTheDocument();
    expect(mockGetStreamerVideos.mock.calls).toEqual([[1], [2], [3], [2]]);
  });

  it("renders clip cards, paginates clips independently and resets videos page on return", async () => {
    // 兩 tab totalPages 不同（3 vs 2），傳錯邊會紅（AAQ 辯論）
    mockGetStreamerVideos.mockImplementation(async (page: number) => ({
      data: [makeVideo({ id: `v${page}`, twitchVideoId: `vid-${page}`, title: `VOD ${page}` })],
      totalPages: 3,
    }));
    mockGetStreamerClips.mockImplementation(async (page: number) => ({
      data: [
        makeClip({
          id: `c${page}`,
          twitchClipId: `clip-${page}`,
          title: `Clip ${page}`,
          creatorName: `clipper${page}`,
        }),
      ],
      totalPages: 2,
    }));
    render(<VideosPage />);

    expect(await screen.findByText("VOD 1")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "next" }));
    expect(await screen.findByText("VOD 2")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "topClips" }));
    expect(await screen.findByText("Clip 1")).toBeInTheDocument();
    expect(screen.getByText("clipper1")).toBeInTheDocument();
    expect(screen.getByText("30s")).toBeInTheDocument();
    expect(screen.getByText(/9,876/)).toBeInTheDocument();
    const clipLink = screen.getByRole("link", { name: /Clip 1/ });
    expect(clipLink).toHaveAttribute("href", "https://clips.twitch.tv/clip1");
    expect(clipLink).toHaveAttribute("target", "_blank");
    expect(clipLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByRole("img", { name: "Clip 1" })).toHaveAttribute("data-fill", "true");
    expect(screen.getByText("page:1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "previous" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "next" })).not.toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "next" }));
    expect(await screen.findByText("Clip 2")).toBeInTheDocument();
    expect(screen.getByText("page:2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "next" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "previous" }));
    expect(await screen.findByText("Clip 1")).toBeInTheDocument();
    expect(mockGetStreamerClips.mock.calls).toEqual([[1], [2], [1]]);

    await userEvent.click(screen.getByRole("button", { name: "latestVods" }));
    expect(await screen.findByText("VOD 1")).toBeInTheDocument();
    expect(screen.getByText("page:1")).toBeInTheDocument();
    // 切回 videos 重置 page 1 且不重複抓（完整呼叫序列）
    expect(mockGetStreamerVideos.mock.calls).toEqual([[1], [2], [1]]);
  });

  it("shows loading states for both tabs and clips empty state", async () => {
    const videosRequest = deferred<{ data: unknown[]; totalPages: number }>();
    const clipsRequest = deferred<{ data: unknown[]; totalPages: number }>();
    mockGetStreamerVideos.mockReturnValue(videosRequest.promise);
    mockGetStreamerClips.mockReturnValue(clipsRequest.promise);
    render(<VideosPage />);

    expect(screen.getByText("loadingVideos")).toBeInTheDocument();
    expect(screen.queryByText(/noVideos/)).not.toBeInTheDocument();

    await act(async () => {
      videosRequest.resolve({ data: [], totalPages: 1 });
    });
    expect(await screen.findByText(/noVideos/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "topClips" }));
    expect(screen.getByText("loadingClips")).toBeInTheDocument();
    expect(screen.queryByText("noClips")).not.toBeInTheDocument();

    await act(async () => {
      clipsRequest.resolve({ data: [], totalPages: 1 });
    });
    expect(await screen.findByText("noClips")).toBeInTheDocument();
    expect(screen.queryByText("loadingClips")).not.toBeInTheDocument();
  });

  it("keeps the previous list when paging fails and retries the same page", async () => {
    let page2Attempts = 0;
    mockGetStreamerVideos.mockImplementation(async (page: number) => {
      if (page === 2 && page2Attempts++ === 0) throw new Error("sync failed");
      return {
        data: [makeVideo({ id: `v${page}`, twitchVideoId: `vid-${page}`, title: `VOD ${page}` })],
        totalPages: 3,
      };
    });
    mockGetStreamerClips.mockResolvedValue({ data: [], totalPages: 1 });
    render(<VideosPage />);

    expect(await screen.findByText("VOD 1")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "next" }));

    expect(await screen.findByText("loadFailed")).toBeInTheDocument();
    expect(screen.getByText("VOD 1")).toBeInTheDocument();
    expect(screen.queryByText(/noVideos/)).not.toBeInTheDocument();
    expect(screen.getByText("page:2")).toBeInTheDocument();

    await userEvent.click(screen.getByText("retry"));
    expect(await screen.findByText("VOD 2")).toBeInTheDocument();
    expect(screen.queryByText("loadFailed")).not.toBeInTheDocument();
    expect(mockGetStreamerVideos.mock.calls).toEqual([[1], [2], [2]]);
  });

  it("ignores a superseded page response and keeps loading until the latest settles", async () => {
    const page2 = deferred<{ data: unknown[]; totalPages: number }>();
    const page3 = deferred<{ data: unknown[]; totalPages: number }>();
    mockGetStreamerVideos.mockImplementation((page: number) => {
      if (page === 2) return page2.promise;
      if (page === 3) return page3.promise;
      return Promise.resolve({ data: [makeVideo({ title: "VOD 1" })], totalPages: 3 });
    });
    mockGetStreamerClips.mockResolvedValue({ data: [], totalPages: 1 });
    render(<VideosPage />);

    expect(await screen.findByText("VOD 1")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "next" }));
    expect(screen.getByText("loadingVideos")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "next" }));
    expect(screen.getByText("page:3")).toBeInTheDocument();

    // 被取代的 p2 先回：內容不顯示、loading 不被 finally 清掉（GW）
    await act(async () => {
      page2.resolve({ data: [makeVideo({ title: "VOD 2" })], totalPages: 3 });
    });
    expect(screen.queryByText("VOD 2")).not.toBeInTheDocument();
    expect(screen.getByText("loadingVideos")).toBeInTheDocument();

    await act(async () => {
      page3.resolve({ data: [makeVideo({ title: "VOD 3" })], totalPages: 3 });
    });
    expect(await screen.findByText("VOD 3")).toBeInTheDocument();
    expect(screen.queryByText("loadingVideos")).not.toBeInTheDocument();
  });

  // 第 6 輪審查 AAV：thumbnailUrl 為 null 時不得渲染 src="" 的 Image
  // （Next 不 throw、dev console.error + 破圖），卡片連結/標題/badge 保留。
  it("renders no img for null thumbnails but keeps card link, title and badge (AAV)", async () => {
    mockGetStreamerVideos.mockResolvedValue({
      data: [makeVideo({ thumbnailUrl: null })],
      totalPages: 1,
    });
    mockGetStreamerClips.mockResolvedValue({
      data: [makeClip({ thumbnailUrl: null })],
      totalPages: 1,
    });
    render(<VideosPage />);

    expect(await screen.findByText("First VOD")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("1h2m3s")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /First VOD/ })).toHaveAttribute(
      "href",
      "https://www.twitch.tv/videos/1"
    );

    await userEvent.click(screen.getByRole("button", { name: "topClips" }));
    expect(await screen.findByText("Great Clip")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("30s")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Great Clip/ })).toHaveAttribute(
      "href",
      "https://clips.twitch.tv/clip1"
    );
  });
});

// ACQ（ACL 殘餘）：auth 未確認前不抓清單（useState 資料 invalidate
// 清不到舊身分），解析成 streamer 後才掛載抓取；未登入顯示 gate
// 錯誤不抓。首幀 loading 初值 true，不閃「沒有影片」。
describe("VideosPage auth gate (ACQ)", () => {
  beforeEach(() => {
    mockGetStreamerVideos.mockReset();
    mockGetStreamerClips.mockReset();
  });

  it("authUnknown 期間顯示重試文案、不抓；解析後才抓", async () => {
    mockGetStreamerVideos.mockResolvedValue({ data: [], totalPages: 1 });
    mockSession = { user: null, loading: false, authUnknown: true, logout: jest.fn() };
    const { rerender } = render(<VideosPage />);

    expect(screen.getByText("authUnknownRetry")).toBeInTheDocument();
    expect(mockGetStreamerVideos).not.toHaveBeenCalled();
    expect(mockGetStreamerClips).not.toHaveBeenCalled();

    mockSession = mockStreamerSession;
    rerender(<VideosPage />);
    expect(await screen.findByText(/noVideos/)).toBeInTheDocument();
    expect(mockGetStreamerVideos).toHaveBeenCalledTimes(1);
    expect(mockGetStreamerVideos).toHaveBeenCalledWith(1);
  });

  it("未登入顯示 gate 錯誤、不抓", () => {
    mockSession = { user: null, loading: false, authUnknown: false, logout: jest.fn() };
    render(<VideosPage />);

    expect(screen.getByText("dashboardLoadFailed")).toBeInTheDocument();
    expect(screen.getByText("dashboardFetchFailed")).toBeInTheDocument();
    expect(mockGetStreamerVideos).not.toHaveBeenCalled();
  });

  it("首幀顯示載入中、不閃沒有影片（loading 初值 true）", async () => {
    const pending = deferred<{ data: unknown[]; totalPages: number }>();
    mockGetStreamerVideos.mockReturnValue(pending.promise);
    // RTL render 會 flush effect（setLoadingVideos(true)），事後斷言
    // 看不到首幀；Profiler onRender 在 commit 時快照 DOM 文字鎖首幀。
    const snapshots: string[] = [];
    render(
      <React.Profiler
        id="videos"
        onRender={() => {
          snapshots.push(document.body.textContent ?? "");
        }}
      >
        <VideosPage />
      </React.Profiler>
    );

    expect(screen.getByText("loadingVideos")).toBeInTheDocument();
    expect(snapshots.some((text) => text.includes("loadingVideos"))).toBe(true);
    expect(snapshots.filter((text) => text.includes("noVideos"))).toEqual([]);

    await act(async () => {
      pending.resolve({ data: [], totalPages: 1 });
    });
    expect(await screen.findByText(/noVideos/)).toBeInTheDocument();
  });
});
