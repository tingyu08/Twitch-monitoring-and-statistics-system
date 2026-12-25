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
});
