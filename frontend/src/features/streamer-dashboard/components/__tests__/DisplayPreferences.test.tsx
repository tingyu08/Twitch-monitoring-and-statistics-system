import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DisplayPreferences } from "../DisplayPreferences";
import type { UiPreferences } from "../../hooks/useUiPreferences";

// 第 6 輪審查 AAU：全域 next-intl mock 丟掉 namespace 與參數值，拆分子元件
// 各自呼叫 useTranslations 時寫錯 namespace 也測不出來；本檔改用感知
// namespace/values 的 mock（比照 ChannelVideosSection.test.tsx 先例）。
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
};

describe("DisplayPreferences", () => {
  it("should render preference toggles and trigger onToggle", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={onToggle} />);

    const headerButton = screen.getByRole("button", { name: /displaySettings/i });
    await user.click(headerButton);

    const summaryToggle = screen.getByLabelText("streamer.layout.summaryCards");
    await user.click(summaryToggle);

    expect(onToggle).toHaveBeenCalledWith("showSummaryCards");
    expect(screen.getByText('streamer.layout.count:{"count":4}')).toBeInTheDocument();
  });

  it("should show compact trigger with current visible count", () => {
    render(<DisplayPreferences preferences={defaultPrefs} compact />);
    expect(screen.getByText(/\(4\/4\)/)).toBeInTheDocument();
  });

  it("should call quick action buttons for missing items", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();
    // AAU：1 顯示 3 隱藏，條件寫反時呼叫次數也不同（2 比 2 抓不到）
    const partialPrefs: UiPreferences = {
      showSummaryCards: true,
      showTimeSeriesChart: false,
      showHeatmapChart: false,
      showSubscriptionChart: false,
    };

    render(<DisplayPreferences preferences={partialPrefs} onToggle={onToggle} />);

    const headerButton = screen.getByRole("button", { name: /displaySettings/i });
    await user.click(headerButton);

    const showAllBtn = screen.getByRole("button", { name: /showAll/ });
    await user.click(showAllBtn);

    expect(onToggle.mock.calls).toEqual([
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
      ["showSubscriptionChart"],
    ]);
  });

  it("should call hideAll in non-compact mode to toggle visible items off", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={onToggle} />);

    const headerButton = screen.getByRole("button", { name: /displaySettings/i });
    await user.click(headerButton);

    const hideAllBtn = screen.getByRole("button", { name: /hideAll/ });
    await user.click(hideAllBtn);

    // All 4 items are visible, so onToggle called for each, in item order
    expect(onToggle.mock.calls).toEqual([
      ["showSummaryCards"],
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
      ["showSubscriptionChart"],
    ]);
  });

  it("compact mode: should open dropdown when button is clicked", async () => {
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} compact />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);

    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
  });

  it("compact mode: should close dropdown when button is clicked again", async () => {
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} compact />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();

    await user.click(triggerBtn);
    expect(screen.queryByTestId("display-preferences-panel")).not.toBeInTheDocument();
  });

  it("compact mode: should call onToggle when toggling a preference", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={onToggle} compact />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);

    const summaryToggle = screen.getByLabelText("streamer.layout.summaryCards");
    await user.click(summaryToggle);

    expect(onToggle).toHaveBeenCalledWith("showSummaryCards");
    // AAU：點面板內部不應觸發 click-outside 關閉
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
  });

  it("compact mode: should show all using show-all button", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();
    // AAU：1 顯示 3 隱藏，條件寫反時呼叫次數也不同（2 比 2 抓不到）
    const partialPrefs: UiPreferences = {
      showSummaryCards: true,
      showTimeSeriesChart: false,
      showHeatmapChart: false,
      showSubscriptionChart: false,
    };

    render(<DisplayPreferences preferences={partialPrefs} onToggle={onToggle} compact />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);

    const showAllBtn = screen.getByTestId("show-all-button");
    await user.click(showAllBtn);

    expect(onToggle.mock.calls).toEqual([
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
      ["showSubscriptionChart"],
    ]);
  });

  it("compact mode: should hide all using hide-all button", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={onToggle} compact />);

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);

    const hideAllBtn = screen.getByTestId("hide-all-button");
    await user.click(hideAllBtn);

    expect(onToggle.mock.calls).toEqual([
      ["showSummaryCards"],
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
      ["showSubscriptionChart"],
    ]);
  });

  it("compact mode: hide-all only toggles currently visible items", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();
    const partialPrefs: UiPreferences = {
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: false,
    };

    render(<DisplayPreferences preferences={partialPrefs} onToggle={onToggle} compact />);

    await user.click(screen.getByTestId("display-preferences-button"));
    await user.click(screen.getByTestId("hide-all-button"));

    expect(onToggle.mock.calls).toEqual([
      ["showSummaryCards"],
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
    ]);
  });

  it("non-compact hide-all skips preferences that are already hidden", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();
    const partialPrefs: UiPreferences = {
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: false,
    };

    render(<DisplayPreferences preferences={partialPrefs} onToggle={onToggle} />);

    await user.click(screen.getByRole("button", { name: /displaySettings/i }));
    await user.click(screen.getByRole("button", { name: /hideAll/ }));

    expect(onToggle.mock.calls).toEqual([
      ["showSummaryCards"],
      ["showTimeSeriesChart"],
      ["showHeatmapChart"],
    ]);
  });

  it("compact mode: should close dropdown when clicking outside", async () => {
    const user = userEvent.setup();

    render(
      <div>
        <div data-testid="outside">Outside</div>
        <DisplayPreferences preferences={defaultPrefs} compact />
      </div>
    );

    const triggerBtn = screen.getByTestId("display-preferences-button");
    await user.click(triggerBtn);
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();

    // Click outside the dropdown
    await user.click(screen.getByTestId("outside"));
    expect(screen.queryByTestId("display-preferences-panel")).not.toBeInTheDocument();
  });

  // AAU 特徵測試：拆分前先鎖住 aria 狀態、面板內容與 click-outside 行為
  it("aria-expanded/aria-controls track the panel in both modes", async () => {
    const user = userEvent.setup();

    const compactRender = render(
      <DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} compact />
    );
    const trigger = screen.getByTestId("display-preferences-button");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const controlsId = trigger.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(document.getElementById(controlsId as string)).toBe(
      screen.getByTestId("display-preferences-panel")
    );
    compactRender.unmount();

    render(<DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />);
    const header = screen.getByRole("button", { name: /displaySettings/i });
    expect(header).toHaveAttribute("aria-expanded", "false");
    await user.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    const fullControlsId = header.getAttribute("aria-controls");
    expect(document.getElementById(fullControlsId as string)).toContainElement(
      screen.getByLabelText("streamer.layout.summaryCards")
    );
    // 非 compact 再點一次收合
    await user.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("streamer.layout.summaryCards")).not.toBeInTheDocument();
  });

  it.each([true, false])(
    "renders all four toggles with checked state matching preferences (compact=%s)",
    async (compact) => {
      const user = userEvent.setup();
      const mixedPrefs: UiPreferences = {
        showSummaryCards: true,
        showTimeSeriesChart: false,
        showHeatmapChart: true,
        showSubscriptionChart: false,
      };

      render(
        <DisplayPreferences preferences={mixedPrefs} onToggle={jest.fn()} compact={compact} />
      );

      // 未展開時 toggle 不在 DOM
      expect(screen.queryByLabelText("streamer.layout.summaryCards")).not.toBeInTheDocument();

      if (compact) {
        await user.click(screen.getByTestId("display-preferences-button"));
      } else {
        await user.click(screen.getByRole("button", { name: /displaySettings/i }));
      }

      // AAU：子元件各自取 t，namespace 寫錯要抓得到（label 來自主函式
      // translatedItems，抓不到子元件自己的 t）；count 值也要驗非 4 的情況
      expect(screen.getByText("streamer.layout.displaySettings")).toBeInTheDocument();
      expect(screen.getByText("streamer.layout.showAll")).toBeInTheDocument();
      expect(screen.getByText("streamer.layout.hideAll")).toBeInTheDocument();
      if (compact) {
        expect(screen.getByText("streamer.layout.showHide")).toBeInTheDocument();
        expect(screen.getByText(/\(2\/4\)/)).toBeInTheDocument();
      } else {
        expect(screen.getByText("streamer.layout.customize")).toBeInTheDocument();
        expect(screen.getByText('streamer.layout.count:{"count":2}')).toBeInTheDocument();
      }

      const expected: Array<[string, boolean]> = [
        ["summaryCards", true],
        ["timeSeries", false],
        ["heatmap", true],
        ["subs", false],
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
    }
  );

  it("non-compact mode does not close when clicking outside", async () => {
    const user = userEvent.setup();

    render(
      <div>
        <div data-testid="outside">Outside</div>
        <DisplayPreferences preferences={defaultPrefs} onToggle={jest.fn()} />
      </div>
    );

    await user.click(screen.getByRole("button", { name: /displaySettings/i }));
    expect(screen.getByLabelText("streamer.layout.summaryCards")).toBeInTheDocument();

    await user.click(screen.getByTestId("outside"));
    expect(screen.getByLabelText("streamer.layout.summaryCards")).toBeInTheDocument();
  });

  it("internal hook integration: hide-all reaches (0/4) and show-all returns to (4/4)", async () => {
    localStorage.clear();
    const user = userEvent.setup();

    render(<DisplayPreferences compact />);

    expect(screen.getByText(/\(4\/4\)/)).toBeInTheDocument();
    await user.click(screen.getByTestId("display-preferences-button"));
    await user.click(screen.getByTestId("hide-all-button"));

    expect(screen.getByText(/\(0\/4\)/)).toBeInTheDocument();
    expect(screen.getByTestId("display-preferences-panel")).toBeInTheDocument();
    for (const labelKey of ["summaryCards", "timeSeries", "heatmap", "subs"]) {
      expect(screen.getByLabelText(`streamer.layout.${labelKey}`)).not.toBeChecked();
    }

    await user.click(screen.getByTestId("show-all-button"));
    expect(screen.getByText(/\(4\/4\)/)).toBeInTheDocument();
    for (const labelKey of ["summaryCards", "timeSeries", "heatmap", "subs"]) {
      expect(screen.getByLabelText(`streamer.layout.${labelKey}`)).toBeChecked();
    }
    localStorage.clear();
  });
});
