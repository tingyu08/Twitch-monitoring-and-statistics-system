import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  TimeRangeSelector,
  getRangeDays,
  getCustomRangeDays,
  type TimeRange,
  type CustomDateRange,
} from "../TimeRangeSelector";

// Mock DateRangePicker to avoid complex date picker testing
jest.mock("../DateRangePicker", () => ({
  DateRangePicker: ({
    onRangeSelect,
    disabled,
    active,
    resetKey,
    appliedRange,
  }: {
    onRangeSelect: (range: { startDate: Date; endDate: Date }) => void;
    disabled?: boolean;
    active?: boolean;
    resetKey?: number;
    appliedRange?: { startDate: Date; endDate: Date } | null;
  }) => (
    <button
      data-testid="date-range-picker"
      data-active={String(active)}
      data-reset-key={String(resetKey)}
      data-applied-start={appliedRange?.startDate.toISOString() ?? ""}
      data-applied-end={appliedRange?.endDate.toISOString() ?? ""}
      disabled={disabled}
      onClick={() =>
        onRangeSelect({
          startDate: new Date("2025-01-01"),
          endDate: new Date("2025-01-10"),
        })
      }
    >
      自訂日期
    </button>
  ),
}));

describe("TimeRangeSelector", () => {
  const mockOnRangeChange = jest.fn();
  const mockOnCustomRangeChange = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("renders all time range options", () => {
    render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={jest.fn()}
      />
    );

    expect(screen.getByText("days7")).toBeInTheDocument();
    expect(screen.getByText("days30")).toBeInTheDocument();
    expect(screen.getByText("days90")).toBeInTheDocument();
    expect(screen.getByText("all")).toBeInTheDocument();
    expect(screen.getByText("label")).toBeInTheDocument();
  });

  // 手機上日曆彈出層以選擇器左緣定位，少了 relative 會改對齊整頁
  it("is the positioning anchor for the calendar popup", () => {
    render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={jest.fn()}
      />
    );
    expect(screen.getByRole("group", { name: "label" })).toHaveClass("relative");
  });

  it("highlights the current selected range", () => {
    render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={jest.fn()}
      />
    );

    const button30 = screen.getByText("days30");
    // 選中的按鈕應該有 bg-purple-600 class
    expect(button30.className).toContain("bg-purple");
  });

  it("calls onRangeChange when a button is clicked", () => {
    render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={jest.fn()}
      />
    );

    fireEvent.click(screen.getByText("days7"));
    expect(mockOnRangeChange).toHaveBeenCalledWith("7");

    fireEvent.click(screen.getByText("days90"));
    expect(mockOnRangeChange).toHaveBeenCalledWith("90");

    fireEvent.click(screen.getByText("all"));
    expect(mockOnRangeChange).toHaveBeenCalledWith("all");
  });

  // loading 用 aria-disabled 而非原生 disabled——被聚焦的預設鈕變原生
  // disabled 會掉焦點到 body 且無還原；aria-disabled 保留焦點、guard 擋觸發。
  it("marks preset buttons aria-disabled (not native disabled) when disabled", () => {
    render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={jest.fn()}
        disabled={true}
      />
    );

    const presetRadios = ["days7", "days30", "days90", "all"];
    presetRadios.forEach((label) => {
      const radio = screen.getByRole("radio", { name: new RegExp(label) });
      expect(radio).toHaveAttribute("aria-disabled", "true");
      // 無原生 disabled 才是防掉焦的關鍵（jsdom 不模擬掉焦，鎖屬性本身）
      expect(radio).not.toBeDisabled();
      expect(radio).not.toHaveAttribute("disabled");
    });
  });

  it("does not call onRangeChange when aria-disabled, and keeps focus on the button", () => {
    const { rerender } = render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={jest.fn()}
      />
    );
    const days7 = screen.getByRole("radio", { name: /days7/ });
    days7.focus();
    expect(document.activeElement).toBe(days7);

    // 父層進 loading：同一節點不重掛、焦點不掉
    rerender(
      <TimeRangeSelector
        currentRange="7"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={jest.fn()}
        disabled={true}
      />
    );
    expect(screen.getByRole("radio", { name: /days7/ })).toBe(days7);
    expect(document.activeElement).toBe(days7);

    fireEvent.click(days7);
    expect(mockOnRangeChange).not.toHaveBeenCalled();
  });

  // resetKey 須透傳 DateRangePicker（失敗退回清選取，中途漏傳會假綠）
  it("passes resetKey through to DateRangePicker", () => {
    const { rerender } = render(
      <TimeRangeSelector
        currentRange="custom"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
        resetKey={0}
      />
    );
    expect(screen.getByTestId("date-range-picker")).toHaveAttribute("data-reset-key", "0");
    rerender(
      <TimeRangeSelector
        currentRange="custom"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
        resetKey={1}
      />
    );
    expect(screen.getByTestId("date-range-picker")).toHaveAttribute("data-reset-key", "1");
  });

  it("renders DateRangePicker when onCustomRangeChange is provided", () => {
    render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );

    expect(screen.getByTestId("date-range-picker")).toBeInTheDocument();
  });

  it("calls onCustomRangeChange and onRangeChange with 'custom' when custom date is selected", () => {
    render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );

    fireEvent.click(screen.getByTestId("date-range-picker"));

    expect(mockOnCustomRangeChange).toHaveBeenCalledWith({
      startDate: new Date("2025-01-01"),
      endDate: new Date("2025-01-10"),
    });
    expect(mockOnRangeChange).not.toHaveBeenCalled();
  });

  it("shows the custom range badge when currentRange is custom", () => {
    render(
      <TimeRangeSelector
        currentRange="custom"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );

    expect(screen.getByText("custom")).toBeInTheDocument();
  });

  // 只有 currentRange 是 custom 時選擇器才算 active，切回預設會重設。
  it("passes active to DateRangePicker based on currentRange", () => {
    const { rerender } = render(
      <TimeRangeSelector
        currentRange="custom"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    expect(screen.getByTestId("date-range-picker")).toHaveAttribute("data-active", "true");

    rerender(
      <TimeRangeSelector
        currentRange="7"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    expect(screen.getByTestId("date-range-picker")).toHaveAttribute("data-active", "false");
  });

  // customRange 須透傳 DateRangePicker appliedRange（標籤顯示生效範圍）
  it("passes customRange through as appliedRange", () => {
    const customRange = { startDate: new Date("2025-03-03"), endDate: new Date("2025-03-10") };
    const { rerender } = render(
      <TimeRangeSelector
        currentRange="custom"
        customRange={customRange}
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    expect(screen.getByTestId("date-range-picker")).toHaveAttribute(
      "data-applied-start",
      customRange.startDate.toISOString()
    );
    expect(screen.getByTestId("date-range-picker")).toHaveAttribute(
      "data-applied-end",
      customRange.endDate.toISOString()
    );
    rerender(
      <TimeRangeSelector
        currentRange="30"
        customRange={null}
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    expect(screen.getByTestId("date-range-picker")).toHaveAttribute("data-applied-start", "");
  });

  // roving tabindex——已選顆唯一 Tab 停點（已選非第一顆才分得出
  // fallback）；custom 無已選時第一顆為停點。
  it("uses roving tabindex with the checked radio (or first when custom) as tab stop", () => {
    const { rerender } = render(
      <TimeRangeSelector
        currentRange="90"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    const radios = screen.getAllByRole("radio");
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1, 0, -1]);

    rerender(
      <TimeRangeSelector
        currentRange="custom"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1, -1]);
    radios.forEach((radio) => expect(radio).toHaveAttribute("aria-checked", "false"));
  });

  // 方向鍵移動並選取（有 state 的 harness 才驗得到 aria-checked 同步），
  // wrap/Home/End，每次按鍵 callback 只呼叫一次。
  it("moves focus and selection with arrow keys, Home and End", async () => {
    const user = userEvent.setup();
    const onRangeChange = jest.fn();
    function Harness() {
      const [range, setRange] = React.useState<TimeRange>("30");
      return (
        <TimeRangeSelector
          currentRange={range}
          onRangeChange={(next) => {
            onRangeChange(next);
            setRange(next);
          }}
          onCustomRangeChange={jest.fn()}
        />
      );
    }
    render(<Harness />);
    const days7 = screen.getByRole("radio", { name: /days7/ });
    const days30 = screen.getByRole("radio", { name: /days30/ });
    const days90 = screen.getByRole("radio", { name: /days90/ });
    const all = screen.getByRole("radio", { name: /all/ });

    days30.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(days90);
    expect(days90).toHaveAttribute("aria-checked", "true");
    expect(days30).toHaveAttribute("aria-checked", "false");
    expect(onRangeChange).toHaveBeenCalledTimes(1);
    expect(onRangeChange).toHaveBeenLastCalledWith("90");

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(all);
    await user.keyboard("{ArrowRight}"); // wrap 回第一顆
    expect(document.activeElement).toBe(days7);
    expect(days7).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{ArrowLeft}"); // wrap 回最後一顆
    expect(document.activeElement).toBe(all);
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(days7);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(all);
    expect(all).toHaveAttribute("aria-checked", "true");
    expect(onRangeChange).toHaveBeenCalledTimes(6);
  });

  // 起算點是有焦點那顆而非已選顆（失敗退回後焦點≠已選，從已選起算
  // 再按右鍵永遠回到同一顆、到不了更右選項）。
  it("starts arrow navigation from the focused radio, not the checked one", async () => {
    const user = userEvent.setup();
    render(
      <TimeRangeSelector
        currentRange="7"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    const days30 = screen.getByRole("radio", { name: /days30/ });
    days30.focus(); // 焦點在 30、已選退回 7 的狀態
    await user.keyboard("{ArrowRight}");
    expect(mockOnRangeChange).toHaveBeenCalledTimes(1);
    expect(mockOnRangeChange).toHaveBeenCalledWith("90");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: /days90/ }));
  });

  // 修飾鍵不攔截（Alt+← 瀏覽器上一頁）；disabled 鎖定時 preventDefault
  // 防捲頁但不移焦不選。
  it("ignores modified arrow keys and locks navigation while disabled", () => {
    const { rerender } = render(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    const days30 = screen.getByRole("radio", { name: /days30/ });
    days30.focus();
    // fireEvent 回傳 false 表示 defaultPrevented
    expect(fireEvent.keyDown(days30, { key: "ArrowLeft", altKey: true })).toBe(true);
    expect(fireEvent.keyDown(days30, { key: "ArrowRight", ctrlKey: true })).toBe(true);
    expect(mockOnRangeChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(days30);

    rerender(
      <TimeRangeSelector
        currentRange="30"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
        disabled={true}
      />
    );
    expect(fireEvent.keyDown(days30, { key: "ArrowDown" })).toBe(false);
    expect(fireEvent.keyDown(days30, { key: "End" })).toBe(false);
    expect(mockOnRangeChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(days30);
  });

  // Tab 只停已選 radio 一顆，下一停是日期選擇器
  it("tabs from the checked radio straight to the date picker", async () => {
    const user = userEvent.setup();
    render(
      <TimeRangeSelector
        currentRange="90"
        onRangeChange={mockOnRangeChange}
        onCustomRangeChange={mockOnCustomRangeChange}
      />
    );
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: /days90/ }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId("date-range-picker"));
  });
});

describe("getRangeDays", () => {
  it("returns correct days for each range", () => {
    expect(getRangeDays("7")).toBe(7);
    expect(getRangeDays("30")).toBe(30);
    expect(getRangeDays("90")).toBe(90);
    expect(getRangeDays("all")).toBe(365);
    expect(getRangeDays("custom")).toBe(30);
  });

  it("returns 30 as default for unknown range", () => {
    // TypeScript 不允許這樣調用，但測試 fallback
    expect(getRangeDays("unknown" as TimeRange)).toBe(30);
  });
});

describe("getCustomRangeDays", () => {
  it("calculates correct number of days for a custom range", () => {
    const range: CustomDateRange = {
      startDate: new Date("2025-01-01"),
      endDate: new Date("2025-01-10"),
    };
    // 1/1 to 1/10 = 10 days (inclusive)
    expect(getCustomRangeDays(range)).toBe(10);
  });

  it("returns 1 for same day range", () => {
    const range: CustomDateRange = {
      startDate: new Date("2025-01-01"),
      endDate: new Date("2025-01-01"),
    };
    expect(getCustomRangeDays(range)).toBe(1);
  });
});
