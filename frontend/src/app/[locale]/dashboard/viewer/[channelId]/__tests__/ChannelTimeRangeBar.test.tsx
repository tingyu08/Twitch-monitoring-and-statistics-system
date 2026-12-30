import { render, screen } from "@testing-library/react";

import { claimAlertSlot } from "@/lib/alertSlot";
import { ChannelTimeRangeBar } from "../ChannelTimeRangeBar";

jest.mock("@/features/viewer-dashboard/components/TimeRangeSelector", () => ({
  TimeRangeSelector: () => <div data-testid="range-selector" />,
}));

const baseProps = {
  t: (key: string) => key,
  selectorResetKey: 0,
  timeRange: "30" as const,
  customRange: null,
  shownTimeRange: "30" as const,
  shownCustomRange: null,
  shownDisplayDays: 30,
  loading: false,
  onRangeChange: jest.fn(),
  onCustomRangeChange: jest.fn(),
};

// rangeError 優先 claim——主動操作回饋不可被常駐 chunk 卡
// 在槽位時間窗內吞掉，搶槽後舊持有者 role 移除、只播 rangeError。
describe("ChannelTimeRangeBar rangeError 播報（ACN）", () => {
  it("steals the alert slot from a resident general holder", () => {
    const { unmount } = render(
      <>
        <div ref={claimAlertSlot}>圖表錯誤</div>
        <ChannelTimeRangeBar {...baseProps} rangeError="換範圍失敗" />
      </>
    );

    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("換範圍失敗");
    expect(screen.getByText("圖表錯誤")).not.toHaveAttribute("role");
    unmount();
  });

  it("renders no alert without a range error", () => {
    const { unmount } = render(<ChannelTimeRangeBar {...baseProps} rangeError={null} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    unmount();
  });
});

// 天數文字跟圖表目前顯示的範圍走，不跟選擇器剛選的新範圍走：
// 載入中圖表還是舊範圍，文字先換會與圖表互相矛盾。
describe("ChannelTimeRangeBar 天數文字跟顯示範圍", () => {
  it("shows custom range text from the shown range", () => {
    render(
      <ChannelTimeRangeBar
        {...baseProps}
        rangeError={null}
        shownTimeRange="custom"
        shownCustomRange={{ startDate: new Date(2026, 0, 1), endDate: new Date(2026, 0, 8) }}
        shownDisplayDays={8}
      />
    );
    expect(screen.getByText("timeRange.customRange")).toBeInTheDocument();
  });

  it("keeps past-days text while a custom range is still loading", () => {
    render(
      <ChannelTimeRangeBar
        {...baseProps}
        rangeError={null}
        timeRange="custom"
        customRange={{ startDate: new Date(2026, 0, 1), endDate: new Date(2026, 0, 8) }}
      />
    );
    expect(screen.getByText("timeRange.showingDays")).toBeInTheDocument();
    expect(screen.queryByText("timeRange.customRange")).not.toBeInTheDocument();
  });

  // 每日統計與範圍都以 UTC 日為界，不標明的話台灣凌晨的直播落在
  // 前一天會被當成錯誤
  it("states that dates are UTC", () => {
    render(<ChannelTimeRangeBar {...baseProps} rangeError={null} />);
    expect(screen.getByText("timeRange.utcNote")).toBeInTheDocument();
  });
});
