import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { addDays, format, startOfDay, startOfMonth, subDays } from "date-fns";

import { DateRangePicker, MAX_CUSTOM_RANGE_DAYS, nextRange } from "../DateRangePicker";

// 第 6 輪審查 CD：不 mock react-day-picker，用真 DayPicker 驗證「點兩個日期」流程。
// 以前 v9 預設第一次點擊就回傳 { from: d, to: d }，單擊即送出單日並關閉。

// 選擇器預設顯示「今天往前 30 天」那個月；取該月 3 號與 10 號，一定早於今天。
const SHOWN_MONTH = startOfMonth(subDays(new Date(), 30));
const DAY_A = addDays(SHOWN_MONTH, 2);
const DAY_B = addDays(SHOWN_MONTH, 9);

function dayButton(container: HTMLElement, date: Date): HTMLButtonElement {
  const cell = container.querySelector(`[data-day="${format(date, "yyyy-MM-dd")}"]`);
  const button = cell?.querySelector("button");
  if (!button) throw new Error(`day ${format(date, "yyyy-MM-dd")} not rendered`);
  return button;
}

describe("viewer DateRangePicker (real DayPicker)", () => {
  it("waits for the second click before emitting and closing", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    const { container } = render(<DateRangePicker onRangeSelect={onRangeSelect} />);

    await user.click(screen.getByRole("button", { name: "selectRange" }));
    await user.click(dayButton(container, DAY_A));

    // 第一下只設定起點：不送出、仍開著、提示選結束日
    expect(onRangeSelect).not.toHaveBeenCalled();
    expect(screen.getByText("selectEnd")).toBeInTheDocument();

    await user.click(dayButton(container, DAY_B));

    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    expect(onRangeSelect).toHaveBeenCalledWith({
      startDate: startOfDay(DAY_A),
      endDate: startOfDay(DAY_B),
    });
    expect(screen.queryByText("selectEnd")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "selected" })).toHaveTextContent(
      `${format(DAY_A, "MM/dd")} - ${format(DAY_B, "MM/dd")}`
    );
  });

  it("orders the range when the second click is earlier", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    const { container } = render(<DateRangePicker onRangeSelect={onRangeSelect} />);

    await user.click(screen.getByRole("button", { name: "selectRange" }));
    await user.click(dayButton(container, DAY_B));
    await user.click(dayButton(container, DAY_A));

    expect(onRangeSelect).toHaveBeenCalledWith({
      startDate: startOfDay(DAY_A),
      endDate: startOfDay(DAY_B),
    });
  });

  it("allows a single-day range by clicking the same day twice", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    const { container } = render(<DateRangePicker onRangeSelect={onRangeSelect} />);

    await user.click(screen.getByRole("button", { name: "selectRange" }));
    await user.click(dayButton(container, DAY_A));
    expect(onRangeSelect).not.toHaveBeenCalled();
    await user.click(dayButton(container, DAY_A));

    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    expect(onRangeSelect).toHaveBeenCalledWith({
      startDate: startOfDay(DAY_A),
      endDate: startOfDay(DAY_A),
    });
  });

  it("disables days earlier than the 365-day limit once a start is picked", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    const { container } = render(<DateRangePicker onRangeSelect={onRangeSelect} />);

    await user.click(screen.getByRole("button", { name: "selectRange" }));
    await user.click(dayButton(container, DAY_A));

    // 往前翻 13 個月，涵蓋起點往前 365 天的邊界
    const prev = container.querySelector<HTMLButtonElement>(".rdp-button_previous");
    if (!prev) throw new Error("previous-month button not found");
    for (let i = 0; i < 13; i += 1) {
      await user.click(prev);
    }

    const lastAllowed = subDays(DAY_A, MAX_CUSTOM_RANGE_DAYS - 1);
    const firstBlocked = subDays(DAY_A, MAX_CUSTOM_RANGE_DAYS);
    expect(dayButton(container, firstBlocked)).toBeDisabled();
    expect(dayButton(container, lastAllowed)).not.toBeDisabled();
    expect(onRangeSelect).not.toHaveBeenCalled();
  });
});

describe("nextRange", () => {
  const start = new Date(2026, 0, 1);

  it("starts a new range when empty or already complete", () => {
    expect(nextRange(undefined, start)).toEqual({ from: start, to: undefined });
    expect(nextRange({ from: start, to: addDays(start, 3) }, addDays(start, 5))).toEqual({
      from: addDays(start, 5),
      to: undefined,
    });
  });

  it("accepts exactly 365 days and rejects 366 in either direction", () => {
    const from = { from: start, to: undefined };
    expect(nextRange(from, addDays(start, 364))).toEqual({ from: start, to: addDays(start, 364) });
    expect(nextRange(from, addDays(start, 365))).toEqual({
      from: addDays(start, 365),
      to: undefined,
    });
    // 往回點（以前不受 disabled.after 限制，可湊出 401 天）
    expect(nextRange(from, subDays(start, 400))).toEqual({
      from: subDays(start, 400),
      to: undefined,
    });
    expect(nextRange(from, subDays(start, 364))).toEqual({ from: subDays(start, 364), to: start });
  });
});
