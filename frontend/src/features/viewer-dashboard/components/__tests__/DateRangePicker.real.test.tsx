import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { addDays, format, startOfDay, startOfMonth, subDays } from "date-fns";

import { DateRangePicker, MAX_CUSTOM_RANGE_DAYS, nextRange } from "../DateRangePicker";

// 不 mock react-day-picker，用真 DayPicker 驗證「點兩個日期」流程。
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

  // 手機上靠 trigger 右緣定位會把日曆推出畫面左側；實際尺寸由
  // e2e/viewer-stats.spec.ts 驗證，這裡鎖定位基準與窄螢幕縮格
  it("anchors the popup to the outer selector on phones and shrinks day cells", async () => {
    const user = userEvent.setup();
    const { container } = render(<DateRangePicker onRangeSelect={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "selectRange" }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("left-0", "sm:left-auto", "sm:right-0", "sm:min-w-[320px]");
    expect(dialog).not.toHaveClass("right-0");
    expect(dialog).not.toHaveClass("min-w-[320px]");
    expect(dialog.parentElement).toHaveClass("sm:relative");
    expect(dialog.parentElement).not.toHaveClass("relative");

    const rules = Array.from(container.querySelector("style")?.sheet?.cssRules ?? []);
    const root = rules.find((rule) => (rule as CSSStyleRule).selectorText === ".rdp-root");
    const style = (root as CSSStyleRule | undefined)?.style;
    expect(style?.getPropertyValue("--rdp-day-width")).toContain("100vw");
    expect(style?.getPropertyValue("--rdp-day_button-width")).toContain("100vw");
  });

  // 舊深色規則用 :global（一般 style 內瀏覽器整條丟棄）＋v8 class 名，
  // 從未生效。逐條驗 selector 在真 DayPicker DOM 上命中（:global/v8 名/未來改名
  // 都會紅），並驗深色月份標題 computed color 真的變亮。
  it("applies dark-mode calendar styles with selectors that match the real DOM (ABH)", async () => {
    const user = userEvent.setup();
    document.documentElement.classList.add("dark");
    try {
      const { container } = render(<DateRangePicker onRangeSelect={jest.fn()} />);
      await user.click(screen.getByRole("button", { name: "selectRange" }));
      // 選起點讓 .rdp-selected 出現（selected 規則才有命中對象）
      await user.click(dayButton(container, DAY_A));

      const styleEl = container.querySelector("style");
      if (!styleEl?.sheet) throw new Error("style element not rendered");
      const selectors = Array.from(styleEl.sheet.cssRules).map(
        (rule) => (rule as CSSStyleRule).selectorText
      );
      // :global 規則會被 CSS parser 丟棄、進不了 cssRules，條數不足即紅
      // （加淺/深箭頭 hover 各一條，6→8 條）
      expect(selectors.length).toBeGreaterThanOrEqual(8);
      for (const selector of selectors) {
        // 逗號 selector 拆開逐個 probe，兩箭頭共用一條規則時
        // 改錯其中一個 class 也會紅（CSS 內不可寫 :not(a, b) 免切壞）
        for (const part of selector.split(",")) {
          const probe = part.trim().replace(/:hover/g, "");
          expect(document.querySelector(probe)).not.toBeNull();
        }
      }
      const caption = container.querySelector(".rdp-caption_label");
      if (!caption) throw new Error("caption label not rendered");
      expect(getComputedStyle(caption).color).toBe("rgb(243, 244, 246)");
    } finally {
      document.documentElement.classList.remove("dark");
    }
  });

  // 月份箭頭深淺色 hover。淺色 selector 在深色 DOM 也命中，只驗存在
  // 不夠——驗 2 主題 × 2 箭頭「最後一條命中該鈕的 hover 規則」顏色（深色
  // 規則寫在淺色之後，最後一條即實際生效者），深色另驗 accent 調亮；
  // aria-disabled 時不得有任何 hover 規則命中（v9 停用用 aria-disabled）。
  it("applies month-arrow hover colors per theme and skips aria-disabled (ABO)", async () => {
    const user = userEvent.setup();
    const { container } = render(<DateRangePicker onRangeSelect={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "selectRange" }));

    const styleEl = container.querySelector("style");
    if (!styleEl?.sheet) throw new Error("style element not rendered");
    const rules = Array.from(styleEl.sheet.cssRules) as CSSStyleRule[];
    const effectiveHover = (button: Element) => {
      let found: CSSStyleRule | undefined;
      for (const rule of rules) {
        for (const part of rule.selectorText.split(",")) {
          const selector = part.trim();
          if (!selector.includes(":hover")) continue;
          if (button.matches(selector.replace(/:hover/g, ""))) found = rule;
        }
      }
      return found;
    };
    const prev = container.querySelector(".rdp-button_previous");
    const next = container.querySelector(".rdp-button_next");
    if (!prev || !next) throw new Error("month arrow buttons not rendered");

    try {
      // 淺色：中性灰底
      for (const arrow of [prev, next]) {
        expect(effectiveHover(arrow)?.style.getPropertyValue("background-color")).toBe("#f3f4f6");
      }
      // 深色：#374151 底＋accent 調亮 #c084fc（紫箭頭對比）
      document.documentElement.classList.add("dark");
      for (const arrow of [prev, next]) {
        const rule = effectiveHover(arrow);
        expect(rule?.style.getPropertyValue("background-color")).toBe("#374151");
        expect(rule?.style.getPropertyValue("--rdp-accent-color")).toBe("#c084fc");
      }
      // 停用箭頭：深淺色都不得命中 hover 規則
      prev.setAttribute("aria-disabled", "true");
      expect(effectiveHover(prev)).toBeUndefined();
      document.documentElement.classList.remove("dark");
      expect(effectiveHover(prev)).toBeUndefined();
    } finally {
      document.documentElement.classList.remove("dark");
    }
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
