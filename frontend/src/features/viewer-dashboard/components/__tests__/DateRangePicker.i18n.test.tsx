import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DateRangePicker } from "../DateRangePicker";
import zhMessages from "../../../../../messages/zh-TW.json";

// 第 6 輪審查 ABB：拆 DateRangeTrigger 前補特徵測試。既有兩份測試靠
// jest.setup 全域 key mock（BH/BW/CD 回歸證據，不動）；本檔用真 zh-TW
// 文案代入，namespace/key/插值參數名寫錯直接 throw（比照 AAW）。
const mockMessages = zhMessages as Record<string, unknown>;

jest.mock("next-intl", () => ({
  useTranslations: (namespace?: string) => {
    let current: unknown = mockMessages;
    for (const part of (namespace ?? "").split(".").filter(Boolean)) {
      current = (current as Record<string, unknown> | undefined)?.[part];
      if (current == null) throw new Error(`unknown i18n namespace: ${namespace}`);
    }
    return (key: string, values?: Record<string, string | number>) => {
      let node: unknown = current;
      for (const part of key.split(".")) {
        node = (node as Record<string, unknown> | undefined)?.[part];
        if (node == null) throw new Error(`unknown i18n key: ${namespace}.${key}`);
      }
      if (typeof node !== "string") {
        throw new Error(`i18n key is not a string: ${namespace}.${key}`);
      }
      return node.replace(/\{(\w+)\}/g, (_match, name: string) => {
        const value = values?.[name];
        if (value === undefined) throw new Error(`missing i18n value ${name} for ${key}`);
        return String(value);
      });
    };
  },
  useLocale: () => "zh-TW",
}));

// 假 DayPicker：兩顆獨立日期按鈕，只驗證元件自己的狀態邏輯
jest.mock("react-day-picker", () => ({
  DayPicker: ({ onSelect }: { onSelect: (range: undefined, clicked: Date) => void }) => (
    <div>
      <button type="button" onClick={() => onSelect(undefined, new Date(2025, 0, 1))}>
        pick-start
      </button>
      <button type="button" onClick={() => onSelect(undefined, new Date(2025, 0, 10))}>
        pick-end
      </button>
    </div>
  ),
}));

describe("viewer DateRangePicker (real zh-TW messages)", () => {
  it("shows the custom label, opens with select-start hint, toggles closed", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);

    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });
    expect(trigger).toHaveTextContent("自訂日期");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger.className).not.toContain("bg-purple-600");

    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("請選擇開始日期")).toBeInTheDocument();

    // 再點一次 trigger 關閉（containerRef 須包住 trigger 與面板）
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("請選擇開始日期")).not.toBeInTheDocument();
  });

  it("closes on outside mousedown but not on inside mousedown", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    fireEvent.mouseDown(screen.getByText("請選擇開始日期"));
    expect(screen.getByText("請選擇開始日期")).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByText("請選擇開始日期")).not.toBeInTheDocument();
  });

  it("keeps the custom label after only the start is picked, then emits on end pick", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    render(<DateRangePicker onRangeSelect={onRangeSelect} />);

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    await user.click(screen.getByRole("button", { name: "pick-start" }));

    // 只選起點：不送出、仍開著、trigger 仍是自訂日期且無紫底
    expect(onRangeSelect).not.toHaveBeenCalled();
    expect(screen.getByText("請選擇結束日期")).toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });
    expect(trigger).toHaveTextContent("自訂日期");
    expect(trigger.className).not.toContain("bg-purple-600");

    await user.click(screen.getByRole("button", { name: "pick-end" }));

    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    expect(onRangeSelect).toHaveBeenCalledWith({
      startDate: new Date(2025, 0, 1),
      endDate: new Date(2025, 0, 10),
    });
    // 起訖日不同，start/end 插值對調會紅；選完自動關閉、trigger 轉紫底
    const selected = screen.getByRole("button", {
      name: "已選擇範圍：01/01 至 01/10，點擊更改",
    });
    expect(selected).toHaveTextContent("01/01 - 01/10");
    expect(selected.className).toContain("bg-purple-600");
    expect(selected).toHaveAttribute("aria-expanded", "false");

    // 重新打開才看得到已選天數
    await user.click(selected);
    expect(screen.getByText("已選擇 10 天")).toBeInTheDocument();
  });

  it("clear resets the trigger and closes without emitting", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    render(<DateRangePicker onRangeSelect={onRangeSelect} />);

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    await user.click(screen.getByRole("button", { name: "pick-start" }));
    await user.click(screen.getByRole("button", { name: "pick-end" }));
    expect(onRangeSelect).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "已選擇範圍：01/01 至 01/10，點擊更改" }));
    await user.click(screen.getByRole("button", { name: "清除" }));

    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });
    expect(trigger).toHaveTextContent("自訂日期");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("已選擇 10 天")).not.toBeInTheDocument();
  });

  // ABP：trigger 宣告 aria-haspopup=dialog，彈出層須有 role=dialog＋名稱，
  // aria-controls 指向彈出層 id；非 modal 不得有 aria-modal。選完範圍後
  // trigger 名稱會變，dialog 名稱須維持 selectRange（不用 labelledby 指 trigger）。
  it("exposes the popup as a named non-modal dialog wired via aria-controls", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);

    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "選擇自訂日期範圍" });
    expect(dialog.id).toBeTruthy();
    expect(trigger).toHaveAttribute("aria-controls", dialog.id);
    expect(dialog).not.toHaveAttribute("aria-modal");
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    // 選完範圍自動關閉；重開後 dialog 名稱不隨 trigger 名稱改變
    await user.click(screen.getByRole("button", { name: "pick-start" }));
    await user.click(screen.getByRole("button", { name: "pick-end" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "已選擇範圍：01/01 至 01/10，點擊更改" }));
    expect(screen.getByRole("dialog", { name: "選擇自訂日期範圍" })).toBeInTheDocument();
  });

  // ABP：清除鈕舊 hover:text-white 淺色白字疊白底消失。toHaveClass 逐
  // token 比對，dark:hover:text-white 不會誤判為裸 hover:text-white。
  it("clear button hover stays visible in light mode", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    const clear = screen.getByRole("button", { name: "清除" });
    expect(clear).toHaveClass("text-gray-500");
    expect(clear).toHaveClass("hover:text-gray-700");
    expect(clear).toHaveClass("dark:text-gray-400");
    expect(clear).toHaveClass("dark:hover:text-white");
    expect(clear).not.toHaveClass("hover:text-white");
  });

  it("does not open when disabled", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} disabled />);

    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });
    expect(trigger).toBeDisabled();
    expect(trigger.className).toContain("opacity-50 cursor-not-allowed");

    await user.click(trigger);
    expect(screen.queryByText("請選擇開始日期")).not.toBeInTheDocument();
  });

  // ABU：footer hint 深色對比。gray-500 疊深底 #1a1b26 僅約 3.5:1，
  // 補 dark:text-gray-400（約 6.6:1）比照清除鈕，淺色維持 gray-500。
  it("footer hint keeps light color and gains a dark-mode contrast color (ABU)", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    const hint = screen.getByText("請選擇開始日期");
    expect(hint).toHaveClass("text-gray-500");
    expect(hint).toHaveClass("dark:text-gray-400");
  });
});

describe("viewer DateRangePicker focus management (ABU)", () => {
  it("moves focus into the dialog on open and Esc restores it to the trigger", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });
    // 初次掛載不搶焦點
    expect(document.activeElement).toBe(document.body);

    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "選擇自訂日期範圍" });
    expect(document.activeElement).toBe(dialog);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("Esc also closes when focus is back on the trigger", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });

    await user.click(trigger);
    trigger.focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("ignores Esc while composing or repeating, then closes on a plain Esc", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    const dialog = screen.getByRole("dialog", { name: "選擇自訂日期範圍" });
    fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape", repeat: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("restores focus to the trigger after clear and after trigger re-click", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });

    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    // Safari 點按鈕不聚焦：焦點停在 dialog 時 fireEvent.click trigger，
    // dialog 卸載焦點掉 body，仍須還原 trigger。
    await user.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
    fireEvent.click(trigger);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("restores focus after auto-close, waiting out a disabled (loading) trigger", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    const { rerender } = render(<DateRangePicker onRangeSelect={onRangeSelect} />);
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });

    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "pick-start" }));
    // 選完日期父層進 loading、trigger 同 commit 變 disabled（正式路徑）
    rerender(<DateRangePicker onRangeSelect={onRangeSelect} disabled />);
    await user.click(screen.getByRole("button", { name: "pick-end" }));
    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // disabled 期間焦點還不了 trigger（focus() 對 disabled 鈕無效）
    expect(document.activeElement).not.toBe(trigger);

    rerender(<DateRangePicker onRangeSelect={onRangeSelect} />);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "已選擇範圍：01/01 至 01/10，點擊更改" })
    );
  });

  it("does not steal focus back if focus moved elsewhere while disabled", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    const { rerender } = render(
      <>
        <DateRangePicker onRangeSelect={onRangeSelect} />
        <button type="button">outside</button>
      </>
    );

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    await user.click(screen.getByRole("button", { name: "pick-start" }));
    rerender(
      <>
        <DateRangePicker onRangeSelect={onRangeSelect} disabled />
        <button type="button">outside</button>
      </>
    );
    await user.click(screen.getByRole("button", { name: "pick-end" }));
    const outside = screen.getByRole("button", { name: "outside" });
    outside.focus();

    rerender(
      <>
        <DateRangePicker onRangeSelect={onRangeSelect} />
        <button type="button">outside</button>
      </>
    );
    expect(document.activeElement).toBe(outside);
  });

  it("outside click closes without ever focusing the trigger", async () => {
    const user = userEvent.setup();
    const onFocus = jest.fn();
    render(
      <>
        <div onFocus={onFocus}>
          <DateRangePicker onRangeSelect={jest.fn()} />
        </div>
        <button type="button">outside</button>
      </>
    );

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    onFocus.mockClear();
    const outside = screen.getByRole("button", { name: "outside" });
    await user.click(outside);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(outside);
    expect(onFocus).not.toHaveBeenCalled();
  });

  it("closes without restoring when focus leaves the container", async () => {
    const user = userEvent.setup();
    render(
      <>
        <DateRangePicker onRangeSelect={jest.fn()} />
        <button type="button">outside</button>
      </>
    );
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });

    await user.click(trigger);
    const outside = screen.getByRole("button", { name: "outside" });
    // 真 Tab 移出（程式 focus() 的 relatedTarget 為 null，刻意不關）
    for (let i = 0; i < 6 && document.activeElement !== outside; i += 1) {
      await user.tab();
    }
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(outside);
    expect(document.activeElement).not.toBe(trigger);
  });

  // ACA：載入失敗退回以 resetKey 清選取/去重（取代 key 重掛）；active 全程
  // true 排除 BW effect 代清，pendingRestore 須存活並在 disabled 解除後還原。
  it("resetKey clears selection and dedup while pending restore survives", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    const { rerender } = render(
      <DateRangePicker onRangeSelect={onRangeSelect} active resetKey={0} />
    );
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });

    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "pick-start" }));
    // 選完父層進 loading（trigger disabled），pending 等待還原
    rerender(<DateRangePicker onRangeSelect={onRangeSelect} active resetKey={0} disabled />);
    await user.click(screen.getByRole("button", { name: "pick-end" }));
    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(trigger);

    // 載入失敗退回：resetKey 遞增＋disabled 解除（不重掛）
    rerender(<DateRangePicker onRangeSelect={onRangeSelect} active resetKey={1} />);
    // 同一 DOM 節點、焦點還原、標籤重設回自訂日期
    expect(screen.getByRole("button", { name: "選擇自訂日期範圍" })).toBe(trigger);
    expect(document.activeElement).toBe(trigger);
    expect(trigger).toHaveTextContent("自訂日期");

    // 去重已清：再選同一段重新 emit
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "pick-start" }));
    await user.click(screen.getByRole("button", { name: "pick-end" }));
    expect(onRangeSelect).toHaveBeenCalledTimes(2);
  });

  it("toggling disabled while open does not pull focus back into the dialog", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<DateRangePicker onRangeSelect={jest.fn()} />);

    await user.click(screen.getByRole("button", { name: "選擇自訂日期範圍" }));
    const pickStart = screen.getByRole("button", { name: "pick-start" });
    pickStart.focus();
    rerender(<DateRangePicker onRangeSelect={jest.fn()} disabled />);
    rerender(<DateRangePicker onRangeSelect={jest.fn()} />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(document.activeElement).toBe(pickStart);
  });

  // ACI：appliedRange（父層生效範圍）顯示於 trigger 標籤與 aria-label；
  // 失敗退回清內部選取後不再只顯示「自訂日期」。
  it("shows appliedRange on the trigger when there is no internal selection", () => {
    render(
      <DateRangePicker
        onRangeSelect={jest.fn()}
        active
        appliedRange={{ startDate: new Date(2025, 1, 3), endDate: new Date(2025, 1, 5) }}
      />
    );
    const trigger = screen.getByRole("button", {
      name: "已選擇範圍：02/03 至 02/05，點擊更改",
    });
    expect(trigger).toHaveTextContent("02/03 - 02/05");
  });

  it("does not show appliedRange when not active (preset range)", () => {
    render(
      <DateRangePicker
        onRangeSelect={jest.fn()}
        active={false}
        appliedRange={{ startDate: new Date(2025, 1, 3), endDate: new Date(2025, 1, 5) }}
      />
    );
    const trigger = screen.getByRole("button", { name: "選擇自訂日期範圍" });
    expect(trigger).toHaveTextContent("自訂日期");
  });

  // ACI：半選（只點起點）後 Esc 關閉，內部 range={from,to:undefined}
  // 非 nullish，標籤仍須顯示生效範圍而非「自訂日期」。
  it("keeps showing appliedRange after a half selection closed with Escape", async () => {
    const user = userEvent.setup();
    render(
      <DateRangePicker
        onRangeSelect={jest.fn()}
        active
        appliedRange={{ startDate: new Date(2025, 1, 3), endDate: new Date(2025, 1, 5) }}
      />
    );
    const trigger = screen.getByRole("button", {
      name: "已選擇範圍：02/03 至 02/05，點擊更改",
    });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "pick-start" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent("02/03 - 02/05");
  });

  // ACI：清除只清內部選取、生效範圍不變，標籤顯示 appliedRange
  it("keeps showing appliedRange after clear", async () => {
    const user = userEvent.setup();
    render(
      <DateRangePicker
        onRangeSelect={jest.fn()}
        active
        appliedRange={{ startDate: new Date(2025, 1, 3), endDate: new Date(2025, 1, 5) }}
      />
    );
    const trigger = screen.getByRole("button", {
      name: "已選擇範圍：02/03 至 02/05，點擊更改",
    });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "清除" }));
    expect(trigger).toHaveTextContent("02/03 - 02/05");
  });

  // ACI：內部完整選取優先於 appliedRange（兩段日期不同才驗得出）
  it("prefers a complete internal selection over appliedRange", async () => {
    const user = userEvent.setup();
    const onRangeSelect = jest.fn();
    render(
      <DateRangePicker
        onRangeSelect={onRangeSelect}
        active
        appliedRange={{ startDate: new Date(2025, 1, 3), endDate: new Date(2025, 1, 5) }}
      />
    );
    const trigger = screen.getByRole("button", {
      name: "已選擇範圍：02/03 至 02/05，點擊更改",
    });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "pick-start" })); // 2025-01-01
    await user.click(screen.getByRole("button", { name: "pick-end" })); // 2025-01-10
    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveTextContent("01/01 - 01/10");
    expect(trigger).toHaveAccessibleName("已選擇範圍：01/01 至 01/10，點擊更改");
  });
});
