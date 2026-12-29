import { render, screen } from "@testing-library/react";
import { DataSummarySection } from "../DataSummarySection";

// 四格數值 *-400（約 1.6-2.1:1）/標籤 *-300/70（約 1.2-1.3:1）
// 疊 gradient tint 淺底未達 AA，鎖淺/深 token 且無裸舊 token
describe("DataSummarySection 對比 token（ACD）", () => {
  it("數值與標籤淺色深一至兩階、深色保留原 token", () => {
    render(
      <DataSummarySection
        dataSummary={{
          totalMessages: 1234,
          totalAggregations: 7,
          channelCount: 56,
          dateRange: { oldest: "2026-01-02T00:00:00.000Z", newest: "2026-12-20T00:00:00.000Z" },
        }}
        privacyLoading={false}
      />
    );
    const messages = screen.getByText("1,234");
    expect(messages).toHaveClass("text-blue-700", "dark:text-blue-400");
    expect(messages).not.toHaveClass("text-blue-400");
    const channels = screen.getByText("56");
    expect(channels).toHaveClass("text-purple-700", "dark:text-purple-400");
    expect(channels).not.toHaveClass("text-purple-400");
    const label = screen.getByText("settings.dataSummary.totalMessages");
    expect(label).toHaveClass("text-blue-800", "dark:text-blue-300/70");
    expect(label).not.toHaveClass("text-blue-300/70");
    const pinkLabel = screen.getByText("settings.dataSummary.oldestRecord", { exact: false });
    expect(pinkLabel).toBeInTheDocument();
    // channelCount 與 followedChannels 標籤同格（數字是追蹤數）
    expect(channels.parentElement).toHaveTextContent("settings.dataSummary.followedChannels");
  });
});
