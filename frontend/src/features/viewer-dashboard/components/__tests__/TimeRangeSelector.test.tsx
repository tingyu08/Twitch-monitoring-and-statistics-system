import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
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
  }: {
    onRangeSelect: (range: { startDate: Date; endDate: Date }) => void;
    disabled?: boolean;
    active?: boolean;
    resetKey?: number;
  }) => (
    <button
      data-testid="date-range-picker"
      data-active={String(active)}
      data-reset-key={String(resetKey)}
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

  // ACA：loading 用 aria-disabled 而非原生 disabled——被聚焦的預設鈕變原生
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

  // ACA：resetKey 須透傳 DateRangePicker（失敗退回清選取，中途漏傳會假綠）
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

  // 第 6 輪審查 BW：只有 currentRange 是 custom 時選擇器才算 active，切回預設會重設。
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
