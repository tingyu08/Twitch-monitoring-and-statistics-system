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
    // ACD：裸 red-400 淺底約 2.6:1（revenue 深底靠 main.dark 走深色版）
    const title = screen.getByText("streamer.charts.states.errorTitle");
    expect(title).toHaveClass("text-red-700", "dark:text-red-200");
    expect(title).not.toHaveClass("dark:text-red-400");
    expect(title).not.toHaveClass("text-red-400");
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

// ACB：共用 chunk 失敗多張錯誤卡同時掛載時只播報一次（alert
// 槽位）；持有者卸載後新卡可播報；announce=false（dialog 內）
// 不參與槽位。withChartBoundary resetProps 讓 render 錯誤在新
// 資料到達時自動恢復、chunk 錯誤不假恢復。
describe("ChartChunkBoundary alert 槽位與 resetProps (ACB)", () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    mockReload.mockClear();
    consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it("三張錯誤卡同時掛載只有一張 role=alert，其餘仍可見可聚焦", () => {
    render(
      <div>
        <ChartChunkErrorCard className="h-[300px]" />
        <ChartChunkErrorCard className="h-[320px]" />
        <ChartChunkErrorCard className="h-[352px]" />
      </div>
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByText("streamer.charts.states.errorTitle")).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: "error.retry" })).toHaveLength(3);
  });

  it("持有者卸載後新掛載的卡取得 alert", () => {
    const { unmount } = render(<ChartChunkErrorCard className="h-32" />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    unmount();
    render(<ChartChunkErrorCard className="h-32" />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("announce=false 不播報也不佔槽位", () => {
    render(
      <div>
        <ChartChunkErrorCard className="py-6" announce={false} />
        <ChartChunkErrorCard className="h-32" />
      </div>
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveClass("h-32");
  });

  it("withChartBoundary resetProps：render 錯誤遇新 data 自動恢復", () => {
    const Chart = withChartBoundary(
      ({ data }: { data: number[] }) => {
        if (data[0] < 0) throw new Error("bad data");
        return <div>chart-{data[0]}</div>;
      },
      "heatmap",
      "h-[320px]",
      ["data"]
    );
    const bad = [-1];
    const good = [7];
    const { rerender } = render(<Chart data={bad} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    rerender(<Chart data={good} />);
    expect(screen.getByText("chart-7")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("withChartBoundary resetProps：chunk 錯誤遇新 data 不假恢復", () => {
    const Chart = withChartBoundary(
      ({ data }: { data: number[] }): never => {
        void data;
        throw new Error("Failed to load chunk abc");
      },
      "heatmap",
      "h-[320px]",
      ["data"]
    );
    const { rerender } = render(<Chart data={[1]} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    rerender(<Chart data={[2]} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});

// ACF：錯誤卡移到 boundary 外（reset 再 throw 不重掛、不重播、
// 焦點不掉）、alert 槽位時間窗接手（常駐卡之後的獨立錯誤仍
// 播報）、resetSignal 外部恢復訊號。
describe("ChartChunkBoundary ACF", () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    mockReload.mockClear();
    consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    jest.useRealTimers();
  });

  it("reset 後仍 throw：同一張卡 DOM、焦點保留、單一 alert", () => {
    const Chart = withChartBoundary(
      ({ data }: { data: number[] }) => {
        if (data[0] < 0) throw new Error("bad data");
        return <div>chart-{data[0]}</div>;
      },
      "heatmap",
      "h-[320px]",
      ["data"]
    );
    const { rerender } = render(<Chart data={[-1]} />);
    const card = screen.getByRole("alert");
    const button = screen.getByRole("button", { name: "error.retry" });
    button.focus();
    expect(document.activeElement).toBe(button);

    // 模擬 channel 頁 60 秒輪詢：新資料身分、錯誤持續
    rerender(<Chart data={[-2]} />);
    expect(screen.getByRole("alert")).toBe(card);
    expect(screen.getByRole("button", { name: "error.retry" })).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    rerender(<Chart data={[-3]} />);
    expect(screen.getByRole("alert")).toBe(card);
    expect(document.activeElement).toBe(button);
  });

  it("真恢復後再壞：新卡重新播報", () => {
    const Chart = withChartBoundary(
      ({ data }: { data: number[] }) => {
        if (data[0] < 0) throw new Error("bad data");
        return <div>chart-{data[0]}</div>;
      },
      "heatmap",
      "h-[320px]",
      ["data"]
    );
    const { rerender } = render(<Chart data={[-1]} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    rerender(<Chart data={[7]} />);
    expect(screen.getByText("chart-7")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    rerender(<Chart data={[-1]} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  // ACK：延遲 throw 的預期語意（自抓資料面板：reset 後先 spinner
  // 健康 commit 收卡、資料到達才 throw）——新卡重掛重新播報，
  // 這是使用者觸發路徑的正確回饋，不做寬限（見 HOC 註解查證）。
  it("延遲 throw（先健康 commit 才壞）：收卡後新卡重新播報", () => {
    const Chart = withChartBoundary(
      ({ phase }: { phase: "bad" | "loading" | "bad-again" }) => {
        if (phase !== "loading") throw new Error("bad data");
        return <div>spinner</div>;
      },
      "revenue-overview",
      "h-32",
      ["phase"]
    );
    const { rerender } = render(<Chart phase="bad" />);
    const firstCard = screen.getByRole("alert");

    rerender(<Chart phase="loading" />);
    expect(screen.getByText("spinner")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    rerender(<Chart phase="bad-again" />);
    const secondCard = screen.getByRole("alert");
    expect(secondCard).not.toBe(firstCard);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("resetSignal 變化觸發重置（revenue 同步 epoch 用）", () => {
    let shouldThrow = true;
    const Chart = withChartBoundary(
      () => {
        if (shouldThrow) throw new Error("bad cached data");
        return <div>panel-ok</div>;
      },
      "revenue-overview",
      "h-32"
    );
    const { rerender } = render(<Chart resetSignal={0} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    shouldThrow = false;
    rerender(<Chart resetSignal={0} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    rerender(<Chart resetSignal={1} />);
    expect(screen.getByText("panel-ok")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("槽位時間窗接手：常駐卡超過時間窗後新卡播報、舊卡 role 移除", () => {
    jest.useFakeTimers();
    const { rerender } = render(
      <div>
        <ChartChunkErrorCard className="h-[300px]" />
      </div>
    );
    const first = screen.getByRole("alert");
    expect(first).toHaveClass("h-[300px]");

    // 時間窗內新卡不播報（同波故障）
    rerender(
      <div>
        <ChartChunkErrorCard className="h-[300px]" />
        <ChartChunkErrorCard className="h-[320px]" />
      </div>
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toBe(first);

    // 超過時間窗後才發生的獨立錯誤接手播報
    jest.advanceTimersByTime(2001);
    rerender(
      <div>
        <ChartChunkErrorCard className="h-[300px]" />
        <ChartChunkErrorCard className="h-[320px]" />
        <ChartChunkErrorCard className="h-[352px]" />
      </div>
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveClass("h-[352px]");
    expect(first).not.toHaveAttribute("role");
  });
});
