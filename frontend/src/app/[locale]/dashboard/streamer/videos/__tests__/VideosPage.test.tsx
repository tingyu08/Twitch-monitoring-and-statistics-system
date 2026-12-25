import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import VideosPage from "../page";

const mockGetStreamerVideos = jest.fn();
const mockGetStreamerClips = jest.fn();

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  // 第 6 輪審查 NZ：LO 讓 VideosPage 用 useLocale，mock 未補導致
  // frontend 全套測試 1 失敗、CI 會擋
  useLocale: () => "zh-TW",
}));

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    // eslint-disable-next-line @next/next/no-img-element -- 測試 mock next/image 本體
    <img {...props} alt={props.alt || ""} />
  ),
}));

jest.mock("@/lib/api/streamer", () => ({
  getStreamerVideos: (...args: unknown[]) => mockGetStreamerVideos(...args),
  getStreamerClips: (...args: unknown[]) => mockGetStreamerClips(...args),
}));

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
