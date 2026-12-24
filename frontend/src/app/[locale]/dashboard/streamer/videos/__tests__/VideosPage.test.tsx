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
  // eslint-disable-next-line @next/next/no-img-element
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    <img {...props} alt={props.alt || ""} />
  ),
}));

jest.mock("@/lib/api/streamer", () => ({
  getStreamerVideos: (...args: unknown[]) => mockGetStreamerVideos(...args),
  getStreamerClips: (...args: unknown[]) => mockGetStreamerClips(...args),
}));

// 第 6 輪審查 EM：請求失敗不得留下 unhandled rejection，要落回空狀態
describe("VideosPage error handling (EM)", () => {
  beforeEach(() => {
    mockGetStreamerVideos.mockReset();
    mockGetStreamerClips.mockReset();
  });

  it("falls back to the empty state when videos/clips requests reject", async () => {
    mockGetStreamerVideos.mockRejectedValue(new Error("sync failed"));
    mockGetStreamerClips.mockRejectedValue(new Error("sync failed"));

    render(<VideosPage />);

    expect(await screen.findByText(/noVideos/)).toBeInTheDocument();
    expect(screen.queryByText("loadingVideos")).not.toBeInTheDocument();

    await userEvent.click(screen.getByText("topClips"));

    await waitFor(() => expect(mockGetStreamerClips).toHaveBeenCalledWith(1));
    expect(await screen.findByText("noClips")).toBeInTheDocument();
    expect(screen.queryByText("loadingClips")).not.toBeInTheDocument();
  });
});
