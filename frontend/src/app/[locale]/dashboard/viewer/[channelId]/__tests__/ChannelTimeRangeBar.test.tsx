import { render, screen } from "@testing-library/react";

import { claimAlertSlot } from "@/features/streamer-dashboard/charts/alertSlot";
import { ChannelTimeRangeBar } from "../ChannelTimeRangeBar";

jest.mock("@/features/viewer-dashboard/components/TimeRangeSelector", () => ({
  TimeRangeSelector: () => <div data-testid="range-selector" />,
}));

const baseProps = {
  t: (key: string) => key,
  selectorResetKey: 0,
  timeRange: "30" as const,
  customRange: null,
  displayDays: 30,
  loading: false,
  onRangeChange: jest.fn(),
  onCustomRangeChange: jest.fn(),
};

// ACN：rangeError 優先 claim——主動操作回饋不可被常駐 chunk 卡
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
