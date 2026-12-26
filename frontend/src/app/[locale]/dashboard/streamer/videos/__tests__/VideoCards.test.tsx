import { render, screen } from "@testing-library/react";

import { VideoCards } from "../VideoCards";
import type { StreamerVideo } from "@/lib/api/streamer";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    // eslint-disable-next-line @next/next/no-img-element -- 測試 mock next/image 本體
    <img {...props} alt={props.alt || ""} />
  ),
}));

const video = {
  twitchVideoId: "v1",
  url: "https://twitch.tv/videos/v1",
  title: "My VOD",
  thumbnailUrl: null,
  duration: "1h",
  createdAt: "2026-03-10T12:00:00.000Z",
  viewCount: 10,
} as unknown as StreamerVideo;

// ADJ：createdAt 壞字串印 "-" 不印 Invalid Date，好卡照常
describe("VideoCards (ADJ)", () => {
  it("shows dash instead of Invalid Date for a bad createdAt", () => {
    const bad = { ...video, twitchVideoId: "bad", title: "Bad Date VOD", createdAt: "not-a-date" };
    const { container } = render(
      <VideoCards videos={[bad, video]} loading={false} hasError={false} locale="en-US" />
    );
    expect(screen.getByText("Bad Date VOD")).toBeInTheDocument();
    expect(screen.getByText("My VOD")).toBeInTheDocument();
    expect(container.textContent).not.toContain("Invalid Date");
    expect(screen.getByText("-")).toBeInTheDocument();
  });
});
