import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ChartChunkErrorCard, withChartBoundary } from "../ChartChunkBoundary";
import { reloadPage } from "@/lib/reload-page";

jest.mock("@/lib/reload-page", () => ({
  reloadPage: jest.fn(),
}));
jest.mock("@/lib/report-client-error", () => ({
  reportClientError: jest.fn(),
}));

const mockReload = reloadPage as jest.Mock;

// 第 6 輪審查 ABX：錯誤卡高度/外觀與 dynamic loading fallback 一致、
// 按鈕是整頁 reload（React.lazy rejected 狀態快取，remount 無效），
// 文案用既有 key：errorTitle + error.retry（重新整理）。
describe("ChartChunkBoundary (ABX)", () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    mockReload.mockClear();
    consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it("錯誤卡 role=alert、帶傳入高度 class、文案走既有 key", () => {
    render(<ChartChunkErrorCard className="theme-card h-[352px]" />);
    const card = screen.getByRole("alert");
    expect(card).toHaveClass("theme-card");
    expect(card).toHaveClass("h-[352px]");
    expect(screen.getByText("streamer.charts.states.errorTitle")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "error.retry" })).toBeInTheDocument();
  });

  it("點重新整理呼叫 reloadPage（整頁 reload 而非 remount）", async () => {
    const user = userEvent.setup();
    render(<ChartChunkErrorCard className="h-32" />);
    await user.click(screen.getByRole("button", { name: "error.retry" }));
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it("withChartBoundary：圖表 throw 時換同高錯誤卡、props 正常透傳", () => {
    const Ok = withChartBoundary(
      ({ label }: { label: string }) => <div>{label}</div>,
      "heatmap",
      "h-[320px]"
    );
    const { rerender } = render(<Ok label="chart-ok" />);
    expect(screen.getByText("chart-ok")).toBeInTheDocument();

    const Broken = withChartBoundary(
      (): never => {
        throw new Error("Loading chunk failed");
      },
      "heatmap",
      "h-[320px]"
    );
    rerender(<Broken />);
    const card = screen.getByRole("alert");
    expect(card).toHaveClass("h-[320px]");
    expect(screen.queryByText("chart-ok")).not.toBeInTheDocument();
  });
});
