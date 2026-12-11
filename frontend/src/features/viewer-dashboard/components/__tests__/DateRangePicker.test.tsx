import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DateRangePicker } from "../DateRangePicker";

// 用假 DayPicker 直接觸發 onSelect，只驗證元件自己的狀態邏輯。
// 第 6 輪審查 CD：元件改用 onSelect 第二個參數（點擊日期）自己組範圍，
// 假元件依序點兩個日期。真 DayPicker 的流程見 DateRangePicker.real.test.tsx。
jest.mock("react-day-picker", () => ({
  DayPicker: ({ onSelect }: { onSelect: (range: undefined, clicked: Date) => void }) => (
    <button
      type="button"
      onClick={() => {
        onSelect(undefined, new Date(2025, 0, 1));
        onSelect(undefined, new Date(2025, 0, 10));
      }}
    >
      pick-fixed-range
    </button>
  ),
}));

const EXPECTED_RANGE = {
  startDate: new Date(2025, 0, 1),
  endDate: new Date(2025, 0, 10),
};

async function pickFixedRange(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "selectRange" }));
  await user.click(screen.getByRole("button", { name: "pick-fixed-range" }));
}

describe("viewer DateRangePicker", () => {
  it("emits the selected range once and shows it", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();

    render(<DateRangePicker onRangeSelect={onRangeSelect} active={false} />);
    await pickFixedRange(user);

    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    expect(onRangeSelect).toHaveBeenCalledWith(EXPECTED_RANGE);
    expect(screen.getByRole("button", { name: "selected" })).toHaveTextContent("01/01 - 01/10");
  });

  // 第 6 輪審查 BH：父層每次 render 傳新 callback 不可重送同一範圍（防迴圈）。
  it("does not re-emit the same range when the parent re-renders with a new callback", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();

    const { rerender } = render(
      <DateRangePicker onRangeSelect={(r) => onRangeSelect(r)} active={false} />
    );
    await pickFixedRange(user);
    rerender(<DateRangePicker onRangeSelect={(r) => onRangeSelect(r)} active />);
    rerender(<DateRangePicker onRangeSelect={(r) => onRangeSelect(r)} active />);

    expect(onRangeSelect).toHaveBeenCalledTimes(1);
  });

  // 第 6 輪審查 BW：選自訂範圍 → 切回預設（active=false）→ 再選同一段，
  // 以前被 lastEmittedRef 去重吞掉，且按鈕仍顯示舊範圍。
  it("resets after the parent switches back to a preset so the same range can be re-selected", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();

    const { rerender } = render(<DateRangePicker onRangeSelect={onRangeSelect} active={false} />);
    await pickFixedRange(user);
    rerender(<DateRangePicker onRangeSelect={onRangeSelect} active />);
    expect(onRangeSelect).toHaveBeenCalledTimes(1);

    // 父層切到預設範圍
    rerender(<DateRangePicker onRangeSelect={onRangeSelect} active={false} />);
    expect(screen.getByRole("button", { name: "selectRange" })).toHaveTextContent("custom");
    expect(screen.queryByText("01/01 - 01/10")).not.toBeInTheDocument();

    // 再選回同一段要重新觸發
    await pickFixedRange(user);
    expect(onRangeSelect).toHaveBeenCalledTimes(2);
    expect(onRangeSelect).toHaveBeenLastCalledWith(EXPECTED_RANGE);
  });

  it("keeps the selection while it stays active", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();

    const { rerender } = render(<DateRangePicker onRangeSelect={onRangeSelect} active={false} />);
    await pickFixedRange(user);
    rerender(<DateRangePicker onRangeSelect={onRangeSelect} active />);

    expect(screen.getByRole("button", { name: "selected" })).toHaveTextContent("01/01 - 01/10");
  });
});
