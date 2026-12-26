import { render, screen } from "@testing-library/react";

import { ChannelSummaryCards } from "../ChannelSummaryCards";

// ACH：五色標籤 *-600/70 on *-50（2.0-3.5:1）、dark *-300/70（3.5-4.4:1）
// 未達 AA，鎖 *-700/dark:*-300 且無 alpha 舊 token
describe("ChannelSummaryCards 對比 token（ACH）", () => {
  it("標籤淺色 -700、深色 -300 不帶 alpha", () => {
    render(
      <ChannelSummaryCards
        t={(key) => key}
        summary={
          {
            totalWatchHours: 1,
            sessionCount: 2,
            totalMessages: 3,
            totalEmotes: 4,
            averageWatchMinutesPerDay: 5,
            firstWatchDate: "2026-01-01",
            lastWatchDate: "2026-01-02",
          } as never
        }
      />
    );
    const cases: [string, string][] = [
      ["stats.totalWatchHours", "blue"],
      ["stats.watchCount", "cyan"],
      ["stats.totalMessages", "green"],
      ["stats.emotes", "yellow"],
      ["stats.dailyAvgMinutes", "purple"],
    ];
    for (const [key, color] of cases) {
      const label = screen.getByText(key);
      expect(label).toHaveClass(`text-${color}-700`, `dark:text-${color}-300`);
      expect(label.className).not.toContain("/70");
    }
  });
});
