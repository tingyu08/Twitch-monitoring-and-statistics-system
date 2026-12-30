import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { BadgeDisplay } from "../BadgeDisplay";
import type { Badge } from "@/lib/api/lifetime-stats";
import zhMessages from "../../../../../messages/zh-TW.json";

// 拆 BadgeTooltip 前先補特徵測試（原無測試）。
// 翻譯 mock 用真 zh-TW 文案代入，namespace/key 寫錯直接 throw
// （子元件自呼 useTranslations 後不再假綠）。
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
}));

function makeBadge(overrides: Partial<Badge> = {}): Badge {
  return {
    id: "loyal-viewer",
    name: "忠實觀眾",
    category: "watch-time",
    unlockedAt: "2026-01-01T00:00:00.000Z",
    progress: 100,
    ...overrides,
  };
}

function mockRectTop(top: number) {
  jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top } as DOMRect);
}

// 狀態文字同時出現在圖示角落標籤與 tooltip 內；tooltip 本體是
// aria-hidden 的 absolute 容器，角落標籤不在其中，靠這個區分兩者。
function tooltipEl(status: string) {
  return screen
    .getAllByText(status)
    .map((el) => el.closest("div[class*='absolute']"))
    .find((el) => el !== null);
}

describe("BadgeDisplay", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("renders nothing for an unknown badge id", () => {
    const { container } = render(<BadgeDisplay badge={makeBadge({ id: "no-such-badge" })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows icon, translated name and unlocked styling by default (md)", () => {
    const { container } = render(<BadgeDisplay badge={makeBadge()} />);

    expect(screen.getByText("⭐")).toBeInTheDocument();
    expect(screen.getByText("忠實觀眾")).toBeInTheDocument();
    const circle = screen.getByText("⭐");
    // loyal-viewer 的 config.color，解鎖時套用且不灰階
    expect(circle.className).toContain("text-blue-400");
    expect(circle.className).toContain("border-current/30");
    expect(circle.className).not.toContain("grayscale");
    // 圖示高度會乘上四排，放大前須核對仍放得進預設卡片高度
    expect(circle.className).toContain("w-10 h-10 lg:w-11 lg:h-11");
    // 未 hover/focus 不顯示 tooltip（條件說明不在 DOM），
    // 但狀態文字標籤常駐可見，不靠灰階區分
    expect(screen.queryByText("累積觀看 10 小時")).not.toBeInTheDocument();
    expect(screen.getByText("已獲得")).toBeInTheDocument();
    expect(container.firstElementChild?.className).not.toContain("z-[100]");
    // 完整資訊在按鈕 accessible name 一次給齊（名稱／狀態／條件／進度）
    expect(
      screen.getByRole("button", { name: "忠實觀眾，已獲得。累積觀看 10 小時。進度 100%" })
    ).toBeInTheDocument();
  });

  it.each([
    ["sm", "w-8 h-8 text-sm"],
    ["lg", "w-16 h-16 text-3xl"],
  ] as const)("applies size=%s classes", (size, classes) => {
    render(<BadgeDisplay badge={makeBadge()} size={size} />);
    expect(screen.getByText("⭐").className).toContain(classes);
  });

  it("hides the name label when showName is false", () => {
    render(<BadgeDisplay badge={makeBadge()} showName={false} />);
    expect(screen.queryByText("忠實觀眾")).not.toBeInTheDocument();
    expect(screen.getByText("⭐")).toBeInTheDocument();
    // 名稱標籤隱藏時 accessible name 仍完整，狀態標籤也仍可見
    expect(
      screen.getByRole("button", { name: "忠實觀眾，已獲得。累積觀看 10 小時。進度 100%" })
    ).toBeInTheDocument();
    expect(screen.getByText("已獲得")).toBeInTheDocument();
  });

  it("treats progress < 100 as locked even with unlockedAt, with floored progress", () => {
    const { container } = render(<BadgeDisplay badge={makeBadge({ progress: 45.9 })} />);

    const circle = screen.getByText("⭐");
    expect(circle.className).toContain("border-slate-700");
    expect(circle.className).toContain("grayscale");
    expect(circle.className).not.toContain("text-blue-400");

    // hover 前只有角落標籤一份狀態文字，accessible name 含鎖定與進度
    expect(screen.getAllByText("未解鎖")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "忠實觀眾，未解鎖。累積觀看 10 小時。進度 45%" })
    ).toBeInTheDocument();

    fireEvent.mouseEnter(container.firstElementChild!);
    // tooltip 開啟後狀態文字多一份（標籤 + tooltip），且 tooltip 對報讀隱藏
    expect(screen.getAllByText("未解鎖")).toHaveLength(2);
    expect(tooltipEl("未解鎖")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText("已獲得")).not.toBeInTheDocument();
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();
    expect(screen.getByText("進度")).toBeInTheDocument();
    // 顯示 floor 後的百分比，進度條寬度用原值
    expect(screen.getByText("45%")).toBeInTheDocument();
    const bar = container.querySelector<HTMLElement>("[style*='width']");
    expect(bar?.style.width).toBe("45.9%");
    expect(bar?.className).toContain("bg-blue-500");
    // locked 時 hover 不放大
    expect(circle.className).not.toContain("scale-105");

    // hover 時名稱出現兩次（標籤 + tooltip 標題）；鎖定名稱不加半透明
    // （對比不足），hover 時轉白
    expect(screen.getAllByText("忠實觀眾")).toHaveLength(2);
    const nameLabel = screen.getAllByText("忠實觀眾")[0];
    expect(nameLabel!.className).toContain("text-white");
    expect(nameLabel!.className).not.toContain("opacity-50");

    fireEvent.mouseLeave(container.firstElementChild!);
    // tooltip 消失，只剩角落標籤的狀態文字
    expect(screen.getAllByText("未解鎖")).toHaveLength(1);
    expect(screen.queryByText("累積觀看 10 小時")).not.toBeInTheDocument();
  });

  it("treats missing unlockedAt as locked even at progress 100", () => {
    const badge = makeBadge({ progress: 100 });
    delete badge.unlockedAt;
    const { container } = render(<BadgeDisplay badge={badge} />);

    fireEvent.mouseEnter(container.firstElementChild!);
    expect(screen.getAllByText("未解鎖")).toHaveLength(2);
    expect(screen.getByText("100%")).toBeInTheDocument();
  });

  it("caps the progress bar width at 100 but shows the raw floored percent", () => {
    const { container } = render(<BadgeDisplay badge={makeBadge({ progress: 150.7 })} />);

    fireEvent.mouseEnter(container.firstElementChild!);
    expect(screen.getAllByText("已獲得")).toHaveLength(2);
    expect(screen.getByText("150%")).toBeInTheDocument();
    const bar = container.querySelector<HTMLElement>("[style*='width']");
    expect(bar?.style.width).toBe("100%");
    expect(bar?.className).toContain("bg-emerald-500");
    // unlocked + hover 放大並抬高 z-index，名稱轉白
    expect(screen.getByText("⭐").className).toContain("scale-105");
    expect(container.firstElementChild?.className).toContain("z-[100]");
  });

  it("places the tooltip below when space above is under 120px", () => {
    mockRectTop(119);
    const { container } = render(<BadgeDisplay badge={makeBadge()} />);

    fireEvent.mouseEnter(container.firstElementChild!);
    const tooltip = tooltipEl("已獲得");
    expect(tooltip?.className).toContain("top-full mt-2");
    // 箭頭在 tooltip 上緣
    expect(container.querySelector("[class*='border-b-slate-700']")).not.toBeNull();
  });

  it("places the tooltip above at exactly 120px of space", () => {
    mockRectTop(120);
    const { container } = render(<BadgeDisplay badge={makeBadge()} />);

    fireEvent.mouseEnter(container.firstElementChild!);
    const tooltip = tooltipEl("已獲得");
    expect(tooltip?.className).toContain("bottom-full mb-2");
    expect(container.querySelector("[class*='border-t-slate-700']")).not.toBeNull();

    // 再次 hover 會依當下位置重算（捲動後空間不足改顯示下方）
    fireEvent.mouseLeave(container.firstElementChild!);
    mockRectTop(0);
    fireEvent.mouseEnter(container.firstElementChild!);
    const tooltip2 = tooltipEl("已獲得");
    expect(tooltip2?.className).toContain("top-full mt-2");
  });

  it("shows the tooltip on keyboard focus and hides it on blur", async () => {
    const user = userEvent.setup();
    mockRectTop(0);
    render(
      <>
        <BadgeDisplay badge={makeBadge()} />
        <button type="button">下一個</button>
      </>
    );

    await user.tab();
    expect(screen.getByRole("button", { name: /忠實觀眾/ })).toHaveFocus();
    // focus 時同 hover 依空間重算位置（上方不足改顯示下方）
    expect(tooltipEl("已獲得")?.className).toContain("top-full mt-2");
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();

    await user.tab();
    expect(screen.queryByText("累積觀看 10 小時")).not.toBeInTheDocument();
  });

  it("keeps the tooltip while either hover or focus remains", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <>
        <BadgeDisplay badge={makeBadge()} />
        <button type="button">下一個</button>
      </>
    );
    const root = container.firstElementChild!;

    // focus 後 hover 再離開：focus 還在，tooltip 不消失；blur 後才消失
    await user.tab();
    fireEvent.mouseEnter(root);
    fireEvent.mouseLeave(root);
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();
    await user.tab();
    expect(screen.queryByText("累積觀看 10 小時")).not.toBeInTheDocument();

    // hover 後 focus 再 blur：hover 還在，tooltip 不消失；mouseLeave 後才消失
    fireEvent.mouseEnter(root);
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: /忠實觀眾/ })).toHaveFocus();
    await user.tab();
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();
    fireEvent.mouseLeave(root);
    expect(screen.queryByText("累積觀看 10 小時")).not.toBeInTheDocument();
  });

  it("closes on Escape even when only hovered, and reopens on next hover", () => {
    const { container } = render(<BadgeDisplay badge={makeBadge()} />);
    const root = container.firstElementChild!;

    fireEvent.mouseEnter(root);
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();

    // 其他鍵不關，Esc 才關（焦點不在徽章上也要有效）
    fireEvent.keyDown(document, { key: "a" });
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("累積觀看 10 小時")).not.toBeInTheDocument();

    // Esc 後重新 hover 會再出現，不被 dismissed 狀態卡住
    fireEvent.mouseLeave(root);
    fireEvent.mouseEnter(root);
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();
  });

  it("closes on outside pointerdown but not on pointerdown inside", () => {
    const { container } = render(<BadgeDisplay badge={makeBadge()} />);
    const root = container.firstElementChild!;

    fireEvent.mouseEnter(root);
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();

    fireEvent.pointerDown(tooltipEl("已獲得")!);
    expect(screen.getByText("累積觀看 10 小時")).toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByText("累積觀看 10 小時")).not.toBeInTheDocument();
  });
});
