import { act, fireEvent, render, screen } from "@testing-library/react";

import { StreamHourlyDialog } from "../StreamHourlyDialog";
import type { HourlyViewerStat } from "@/lib/api/viewer";

const mockGetHourly = jest.fn();

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: {
    getChannelStreamHourlyStats: (...args: unknown[]) => mockGetHourly(...args),
  },
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock("recharts", () => ({
  AreaChart: ({ data }: { data: HourlyViewerStat[] }) => (
    <div data-testid="hourly-chart">{data.map((d) => d.viewers).join(",")}</div>
  ),
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const baseProps = {
  open: true,
  onOpenChange: jest.fn(),
  channelId: "ch1",
  date: "2026-03-10T02:00:00.000Z",
  title: "Stream",
};

describe("StreamHourlyDialog", () => {
  beforeEach(() => {
    mockGetHourly.mockReset();
  });

  // 第 6 輪審查 BO N1：有 sessionId 時以 sessionId 查詢
  it("requests hourly stats by sessionId when provided", async () => {
    mockGetHourly.mockResolvedValue([{ timestamp: "2026-03-10T14:00:00.000Z", viewers: 55 }]);

    render(<StreamHourlyDialog {...baseProps} sessionId="sess-evening" />);

    expect(mockGetHourly).toHaveBeenCalledWith("ch1", { sessionId: "sess-evening" });
    expect(await screen.findByTestId("hourly-chart")).toHaveTextContent("55");
  });

  it("falls back to date when sessionId is missing (legacy cached data)", async () => {
    mockGetHourly.mockResolvedValue([]);

    render(<StreamHourlyDialog {...baseProps} sessionId={null} />);

    expect(mockGetHourly).toHaveBeenCalledWith("ch1", { date: "2026-03-10T02:00:00.000Z" });
    expect(await screen.findByText("charts.noHourlyData")).toBeInTheDocument();
  });

  // 第 6 輪審查 BO N2：切換場次時舊請求較晚回來不能覆蓋新場次，也不能提前關掉 loading
  it("ignores stale responses after switching sessions", async () => {
    const first = deferred<HourlyViewerStat[] | null>();
    const second = deferred<HourlyViewerStat[] | null>();
    mockGetHourly.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { rerender, container } = render(
      <StreamHourlyDialog {...baseProps} sessionId="sess-a" />
    );
    rerender(<StreamHourlyDialog {...baseProps} sessionId="sess-b" />);

    // 舊請求先回來：仍在載入新場次，不顯示舊資料
    await act(async () => {
      first.resolve([{ timestamp: "2026-03-10T02:00:00.000Z", viewers: 11 }]);
      await first.promise;
    });
    expect(container.querySelector(".animate-spin")).toBeTruthy();
    expect(screen.queryByTestId("hourly-chart")).not.toBeInTheDocument();

    await act(async () => {
      second.resolve([{ timestamp: "2026-03-10T14:00:00.000Z", viewers: 55 }]);
      await second.promise;
    });
    expect(screen.getByTestId("hourly-chart")).toHaveTextContent("55");
    expect(screen.getByTestId("hourly-chart")).not.toHaveTextContent("11");
  });

  it("clears previous session data when opening another session", async () => {
    mockGetHourly.mockResolvedValueOnce([
      { timestamp: "2026-03-10T02:00:00.000Z", viewers: 11 },
    ]);
    const { rerender } = render(<StreamHourlyDialog {...baseProps} sessionId="sess-a" />);
    expect(await screen.findByTestId("hourly-chart")).toHaveTextContent("11");

    const pending = deferred<HourlyViewerStat[] | null>();
    mockGetHourly.mockReturnValueOnce(pending.promise);
    rerender(<StreamHourlyDialog {...baseProps} open={false} sessionId="sess-a" />);
    rerender(<StreamHourlyDialog {...baseProps} sessionId="sess-b" />);

    expect(screen.queryByTestId("hourly-chart")).not.toBeInTheDocument();

    await act(async () => {
      pending.resolve(null);
      await pending.promise;
    });
    expect(screen.getByText("charts.noHourlyData")).toBeInTheDocument();
  });

  // 第 6 輪審查 CF：失敗顯示錯誤與重試，不是「無詳細分析資料」；重試成功後顯示圖表
  it("shows error with retry on failure and reloads on retry", async () => {
    mockGetHourly
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce([{ timestamp: "2026-03-10T14:00:00.000Z", viewers: 77 }]);

    render(<StreamHourlyDialog {...baseProps} sessionId="sess-a" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("charts.hourlyLoadFailed");
    expect(screen.queryByText("charts.noHourlyData")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));

    expect(await screen.findByTestId("hourly-chart")).toHaveTextContent("77");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockGetHourly).toHaveBeenCalledTimes(2);
  });
});
