import { render, screen } from "@testing-library/react";

import { ChannelSearchHeader } from "../ChannelSearchHeader";

// ACH：placeholder purple-400/dark:purple-300/50（2.6/2.3:1）、計數
// purple-600/60（約 2.9:1）未達 AA，鎖加深後 token
describe("ChannelSearchHeader 對比 token（ACH）", () => {
  it("placeholder 與計數淺/深 token 達 AA 階", () => {
    const { container } = render(
      <ChannelSearchHeader
        t={(key) => key}
        filteredCount={3}
        totalPages={1}
        effectivePage={1}
        searchQuery=""
        onSearchChange={() => {}}
      />
    );
    const input = screen.getByRole("textbox");
    expect(input).toHaveClass("placeholder-purple-600", "dark:placeholder-purple-300");
    expect(input.className).not.toContain("placeholder-purple-400");
    const count = screen.getByText(/viewer\.channelCount/);
    expect(count).toHaveClass("text-purple-700", "dark:text-purple-300");
    const icon = container.querySelector("svg");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-purple-600", "dark:text-purple-300");
  });

  // ADC：無資料傳 null 隱藏計數（首載等待/失敗不顯示 0 個頻道）
  it("filteredCount null 時不顯示計數 (ADC)", () => {
    render(
      <ChannelSearchHeader
        t={(key) => key}
        filteredCount={null}
        totalPages={1}
        effectivePage={1}
        searchQuery=""
        onSearchChange={() => {}}
      />
    );
    expect(screen.queryByText(/viewer\.channelCount/)).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });
});
