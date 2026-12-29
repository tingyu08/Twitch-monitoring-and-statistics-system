import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DisplayPreferences } from "../DisplayPreferences";
import { useUiPreferences, type UiPreferences } from "../../hooks/useUiPreferences";

// 全域 next-intl mock 丟掉 namespace 與參數值，拆分子元件
// 各自呼叫 useTranslations 時寫錯 namespace 也測不出來；本檔改用感知
// namespace/values 的 mock（比照 ChannelVideosSection.test.tsx 先例）。
// 非 compact 版面與內部 hook fallback 已刪（零正式消費者），
// 原非 compact 案的覆蓋逐案核對後由 compact 案承接（見各案註解）。
jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string, values?: Record<string, unknown>) =>
    values ? `${ns}.${key}:${JSON.stringify(values)}` : `${ns}.${key}`,
  useLocale: () => "en",
}));

const defaultPrefs: UiPreferences = {
  showSummaryCards: true,
  showTimeSeriesChart: true,
  showHeatmapChart: true,
  showSubscriptionChart: true,
  showGameStatsChart: true,
};

describe("DisplayPreferences", () => {
  it("should show trigger with current visible count", () => {
    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);
    // 計數 span 在 bg-gray-800/hover
    // gray-700 鈕內，gray-400 hover 僅 3.96，須 gray-300
    expect(screen.getByText(/\(5\/5\)/)).toHaveClass("text-gray-300");
  });

  it("should open dropdown when button is clicked", async () => {
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);

    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
  });

  it("should close dropdown when button is clicked again", async () => {
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();

    await user.click(triggerBtn);
    expect(screen.queryByTestId("display-preferences-panel")).not.toBeInTheDocument();
    // 收合後 aria-expanded 回 false 原僅非 compact 案在守，搬至此
    expect(triggerBtn).toHaveAttribute("aria-expanded", "false");
  });

  it("should call onToggle when toggling a preference", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={onToggle} />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);

    const summaryToggle = screen.getByLabelText("streamer.layout.summaryCards");
    await user.click(summaryToggle);

    expect(onToggle).toHaveBeenCalledWith("showSummaryCards");
    // 點面板內部不應觸發 click-outside 關閉
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
  });

  it("should show all using show-all button", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();
    // 1 顯示 3 隱藏，條件寫反時呼叫次數也不同（2 比 2 抓不到）
    const partialPrefs: UiPreferences = {
      showSummaryCards: true,
      showTimeSeriesChart: false,
      showHeatmapChart: false,
      showSubscriptionChart: false,
      showGameStatsChart: false,
    };

    render(<DisplayPreferences preferences={partialPrefs} onToggle={onToggle} />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);

    // 以文字找鈕點擊，鎖 showAll 文字與行為綁定（原僅非 compact
    // 案以文字點擊，testid 點擊分不出 showAll/hideAll 文字對調）
    await user.click(screen.getByRole("button", { name: /showAll/ }));

    expect(onToggle.mock.calls).toEqual([
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
      ["showSubscriptionChart"],
      ["showGameStatsChart"],
    ]);
  });

  it("should hide all using hide-all button", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={onToggle} />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);

    // 同上，鎖 hideAll 文字與行為綁定
    await user.click(screen.getByRole("button", { name: /hideAll/ }));

    // All 5 items are visible, so onToggle called for each, in item order
    expect(onToggle.mock.calls).toEqual([
      ["showSummaryCards"],
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
      ["showSubscriptionChart"],
      ["showGameStatsChart"],
    ]);
  });

  it("hide-all only toggles currently visible items", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();
    const partialPrefs: UiPreferences = {
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: false,
      showGameStatsChart: false,
    };

    render(<DisplayPreferences preferences={partialPrefs} onToggle={onToggle} />);

    await user.click(screen.getByTestId("display-preferences-button"));
    await user.click(screen.getByTestId("hide-all-button"));

    expect(onToggle.mock.calls).toEqual([
      ["showSummaryCards"],
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
    ]);
  });

  it("should close dropdown when clicking outside", async () => {
    const user = userEvent.setup();

    render(
      <div>
        <div data-testid="outside">Outside</div>
        <DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />
      </div>
    );

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();

    // Click outside the dropdown
    await user.click(screen.getByTestId("outside"));
    expect(screen.queryByTestId("display-preferences-panel")).not.toBeInTheDocument();
  });

  // 特徵測試：鎖住 aria 狀態、面板內容與 click-outside 行為
  it("aria-expanded/aria-controls track the panel", async () => {
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);
    const trigger = screen.getByTestId("display-preferences-button");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const controlsId = trigger.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(document.getElementById(controlsId as string)).toBe(
      screen.getByTestId("display-preferences-panel")
    );
  });

  it("renders all five toggles with checked state matching preferences", async () => {
    const user = userEvent.setup();
    const mixedPrefs: UiPreferences = {
      showSummaryCards: true,
      showTimeSeriesChart: false,
      showHeatmapChart: true,
      showSubscriptionChart: false,
      showGameStatsChart: false,
    };

    render(<DisplayPreferences preferences={mixedPrefs} onToggle={jest.fn()} />);

    // 未展開時 toggle 不在 DOM
    expect(screen.queryByLabelText("streamer.layout.summaryCards")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("display-preferences-button"));

    // 子元件各自取 t，namespace 寫錯要抓得到（label 來自主函式
    // translatedItems，抓不到子元件自己的 t）；計數也要驗非 4 的情況
    expect(screen.getByText("streamer.layout.displaySettings")).toBeInTheDocument();
    expect(screen.getByText("streamer.layout.showAll")).toBeInTheDocument();
    expect(screen.getByText("streamer.layout.hideAll")).toBeInTheDocument();
    expect(screen.getByText("streamer.layout.showHide")).toBeInTheDocument();
    expect(screen.getByText(/\(2\/5\)/)).toBeInTheDocument();

    const expected: Array<[string, boolean]> = [
      ["summaryCards", true],
      ["timeSeries", false],
      ["heatmap", true],
      ["subs", false],
      ["gameStats", false],
    ];
    for (const [labelKey, checked] of expected) {
      expect(screen.getByText(`streamer.layout.${labelKey}`)).toBeInTheDocument();
      expect(screen.getByText(`streamer.layout.${labelKey}Desc`)).toBeInTheDocument();
      const toggle = screen.getByLabelText(`streamer.layout.${labelKey}`);
      if (checked) {
        expect(toggle).toBeChecked();
      } else {
        expect(toggle).not.toBeChecked();
      }
    }
  });

  // 內部 fallback 刪除後，整合案改以真 useUiPreferences harness
  // 比照 streamer/page 接線（不可用 useState 代替：本案價值是驗同一
  // 事件連續 toggle 4 次靠 hook 的 functional update，頁面測試全
  // mock hook、hook 自家測試無批次切換）。
  it("real hook integration: hide-all reaches (0/5) and show-all returns to (5/5)", async () => {
    localStorage.clear();
    const user = userEvent.setup();

    function Harness() {
      const { preferences, togglePreference } = useUiPreferences();
      return <DisplayPreferences preferences={preferences} onToggle={togglePreference} />;
    }
    render(<Harness />);

    expect(screen.getByText(/\(5\/5\)/)).toBeInTheDocument();
    await user.click(screen.getByTestId("display-preferences-button"));
    await user.click(screen.getByTestId("hide-all-button"));

    expect(screen.getByText(/\(0\/5\)/)).toBeInTheDocument();
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
    for (const labelKey of ["summaryCards", "timeSeries", "heatmap", "subs", "gameStats"]) {
      expect(screen.getByLabelText(`streamer.layout.${labelKey}`)).not.toBeChecked();
    }

    await user.click(screen.getByTestId("show-all-button"));
    expect(screen.getByText(/\(5\/5\)/)).toBeInTheDocument();
    for (const labelKey of ["summaryCards", "timeSeries", "heatmap", "subs", "gameStats"]) {
      expect(screen.getByLabelText(`streamer.layout.${labelKey}`)).toBeChecked();
    }
    localStorage.clear();
  });

  // Esc 關閉下拉並還原焦點至 trigger（原只有點擊外部/再點 trigger）
  it("Escape closes dropdown and restores focus to trigger", async () => {
    const user = userEvent.setup();
    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);
    const trigger = screen.getByTestId("display-preferences-button");
    await user.click(trigger);
    // 焦點移到面板內 toggle 後 Esc，一樣關閉且焦點回 trigger
    screen.getByLabelText("streamer.layout.summaryCards").focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("display-preferences-panel")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(trigger);
  });

  // 組字中/repeat 的 Esc 不誤關（比照 DateRangePicker/DialogPanel）
  it("composing or repeat Escape does not close dropdown", async () => {
    const user = userEvent.setup();
    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);
    const trigger = screen.getByTestId("display-preferences-button");
    await user.click(trigger);
    fireEvent.keyDown(trigger, { key: "Escape", isComposing: true });
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
    fireEvent.keyDown(trigger, { key: "Escape", repeat: true });
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
  });

  // 點面板留白焦點落容器（tabIndex=-1），Esc 仍關得掉；
  // 無 tabIndex 時焦點掉 body、容器收不到 Esc（殭屍面板）
  it("clicking panel blank area keeps Escape working", async () => {
    const user = userEvent.setup();
    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);
    const trigger = screen.getByTestId("display-preferences-button");
    await user.click(trigger);
    await user.click(screen.getByText("streamer.layout.showHide"));
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("display-preferences-panel")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  // 焦點 Tab 移出容器關閉（比照 DateRangePicker onBlur）；
  // relatedTarget null（點留白/視窗失焦）不關
  it("focus leaving container closes, null relatedTarget does not", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button type="button">outside</button>
        <DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />
      </div>
    );
    const trigger = screen.getByTestId("display-preferences-button");
    await user.click(trigger);
    fireEvent.focusOut(trigger, { relatedTarget: null });
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
    fireEvent.focusOut(trigger, { relatedTarget: screen.getByText("outside") });
    expect(screen.queryByTestId("display-preferences-panel")).not.toBeInTheDocument();
  });

  // sr-only Enabled/Disabled 硬編碼英文刪除（與 checkbox 原生
  // checked 播報重複）；aria-describedby 改指可見說明逐項播報
  it("toggles describe via visible description, no Enabled/Disabled text", async () => {
    const user = userEvent.setup();
    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);
    await user.click(screen.getByTestId("display-preferences-button"));
    for (const labelKey of ["summaryCards", "timeSeries", "heatmap", "subs", "gameStats"]) {
      expect(screen.getByLabelText(`streamer.layout.${labelKey}`)).toHaveAccessibleDescription(
        `streamer.layout.${labelKey}Desc`
      );
    }
    expect(screen.queryByText(/Enabled|Disabled/)).not.toBeInTheDocument();
  });
});
