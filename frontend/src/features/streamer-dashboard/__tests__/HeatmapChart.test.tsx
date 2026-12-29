import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HeatmapChart } from "../charts/HeatmapChart";
import type { HeatmapCell } from "@/lib/api/streamer";
import zhMessages from "../../../../messages/zh-TW.json";

// 翻譯 mock 用真 zh-TW 文案代入，namespace/key 寫錯或
// 缺插值直接 throw。原本全域 mock 只回 key，摘要/tooltip 斷言全是空斷言
// （只驗含 "ariaLabel"、168 格 title 全中），拆分搬移的程式等於沒鎖。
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

describe("HeatmapChart", () => {
  const mockData: HeatmapCell[] = [
    { dayOfWeek: 1, hour: 20, value: 3.5 }, // 週一 20:00
    { dayOfWeek: 2, hour: 21, value: 2.0 }, // 週二 21:00
    { dayOfWeek: 5, hour: 19, value: 4.5 }, // 週五 19:00
    { dayOfWeek: 0, hour: 14, value: 1.0 }, // 週日 14:00
  ];

  // 列順序為 Mon..Sat, Sun（dayOfWeek 1..6, 0），每列 24 格
  const ROW_ORDER = [1, 2, 3, 4, 5, 6, 0];
  const EMPTY_COLOR = "rgb(31, 41, 55)"; // #1f2937

  const cellsByPosition = () =>
    screen.getAllByRole("gridcell").map((cell, idx) => ({
      dayOfWeek: ROW_ORDER[Math.floor(idx / 24)],
      hour: idx % 24,
      color: (cell as HTMLElement).style.backgroundColor,
      title: cell.getAttribute("title"),
    }));

  const cellAt = (dayOfWeek: number, hour: number) =>
    cellsByPosition().find((c) => c.dayOfWeek === dayOfWeek && c.hour === hour);

  beforeEach(() => {
    // repo/CI 未固定 TZ：驗特定格子的案先把本地偏移釘成 UTC
    jest.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(0);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("should render without crashing", () => {
    render(<HeatmapChart data={mockData} />);

    expect(screen.getByText("開台時段熱力圖 (小時數)")).toBeInTheDocument();
  });

  it("should render all day labels", () => {
    render(<HeatmapChart data={mockData} />);

    for (const day of ["週一", "週二", "週三", "週四", "週五", "週六", "週日"]) {
      expect(screen.getByText(day)).toBeInTheDocument();
    }
  });

  it("should render hour labels (0-23)", () => {
    render(<HeatmapChart data={mockData} />);

    // Check a few hour labels - use getAllByText since some numbers appear in legend too
    expect(screen.getAllByText("0").length).toBeGreaterThan(0);
    expect(screen.getAllByText("12").length).toBeGreaterThan(0);
    expect(screen.getByText("23")).toBeInTheDocument();
  });

  it("should render legend with color scale", () => {
    render(<HeatmapChart data={mockData} range="7d" />);

    // 7d bins: 0, 0.2, 0.4, 0.6, 0.8, 1
    expect(screen.getAllByText("0").length).toBeGreaterThan(0);
    expect(screen.getByText("0.2")).toBeInTheDocument();
    expect(screen.getByText("0.4")).toBeInTheDocument();
    expect(screen.getByText("0.6")).toBeInTheDocument();
    expect(screen.getByText("0.8")).toBeInTheDocument();
    expect(screen.getAllByText("1").length).toBeGreaterThan(0);
  });

  it("should scale legend bins for 30d and 90d ranges", () => {
    const { rerender } = render(<HeatmapChart data={mockData} range="30d" />);

    expect(screen.getByText("0.8")).toBeInTheDocument();
    expect(screen.getByText("1.6")).toBeInTheDocument();
    expect(screen.getByText("2.4")).toBeInTheDocument();
    expect(screen.getByText("3.2")).toBeInTheDocument();
    expect(screen.getAllByText("4").length).toBeGreaterThan(0);

    rerender(<HeatmapChart data={mockData} range="90d" />);

    expect(screen.getByText("2.4")).toBeInTheDocument();
    expect(screen.getByText("4.8")).toBeInTheDocument();
    expect(screen.getByText("7.2")).toBeInTheDocument();
    expect(screen.getByText("9.6")).toBeInTheDocument();
    expect(screen.getAllByText("12").length).toBeGreaterThan(0);
  });

  it("should render 7 rows (days) x 24 columns (hours) of cells", () => {
    render(<HeatmapChart data={mockData} />);

    expect(screen.getAllByRole("gridcell")).toHaveLength(168);
  });

  it("should render with empty data", () => {
    render(<HeatmapChart data={[]} />);

    expect(screen.getByText("開台時段熱力圖 (小時數)")).toBeInTheDocument();
    expect(screen.getAllByRole("gridcell")).toHaveLength(168);
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("開台時段熱力圖：無資料");
  });

  it("applies exact tooltip and aria-label values to cells", () => {
    render(<HeatmapChart data={mockData} />);

    expect(cellAt(1, 20)?.title).toBe("週一 20:00 - 3.5 小時");
    expect(cellAt(3, 10)?.title).toBe("週三 10:00 - 0.0 小時");
    const cell = screen.getByTitle("週五 19:00 - 4.5 小時");
    expect(cell.getAttribute("aria-label")).toBe("週五 19:00，開台 4.5 小時");
  });

  it("should have hover styling on cells", () => {
    render(<HeatmapChart data={mockData} />);

    const cells = document.querySelectorAll(".hover\\:ring-2");
    expect(cells.length).toBe(168);
  });

  it("should be responsive with overflow scroll on mobile", () => {
    render(<HeatmapChart data={mockData} />);

    const container = document.querySelector(".overflow-x-auto");
    expect(container).toBeInTheDocument();
  });

  // 只用 7d 測顏色是假綠（倍率 1，誤傳 BASE bins 也綠），
  // 用 30d bins [0, 0.8, 1.6, 2.4, 3.2, 4] 鎖邊界（<= 落該級），
  // 同一份資料 rerender 7d 驗顏色跟著 range 變。
  it("colors cells by the range-scaled bins, including boundaries and above-max", () => {
    const data: HeatmapCell[] = [
      { dayOfWeek: 1, hour: 0, value: 0.8 }, // 30d: <=0.8 第一級
      { dayOfWeek: 1, hour: 1, value: 0.81 }, // 30d: <=1.6 第二級
      { dayOfWeek: 1, hour: 2, value: 4 }, // 30d: <=4 第五級
      { dayOfWeek: 1, hour: 3, value: 4.1 }, // 30d: 超過最後一級
    ];
    const { rerender } = render(<HeatmapChart data={data} range="30d" />);

    expect(cellAt(1, 0)?.color).toBe("rgb(43, 79, 120)"); // #2b4f78
    expect(cellAt(1, 1)?.color).toBe("rgb(50, 102, 154)"); // #32669a
    expect(cellAt(1, 2)?.color).toBe("rgb(74, 175, 255)"); // #4aafff
    expect(cellAt(1, 3)?.color).toBe("rgb(102, 190, 255)"); // #66beff
    expect(cellAt(1, 4)?.color).toBe(EMPTY_COLOR);

    rerender(<HeatmapChart data={data} range="7d" />);

    // 7d bins [0, 0.2, 0.4, 0.6, 0.8, 1]：0.8 落第四級、0.81 落第五級
    expect(cellAt(1, 0)?.color).toBe("rgb(66, 150, 223)"); // #4296df
    expect(cellAt(1, 1)?.color).toBe("rgb(74, 175, 255)"); // #4aafff
  });

  it("defaults to the 30d range when range is omitted", () => {
    render(<HeatmapChart data={[{ dayOfWeek: 1, hour: 0, value: 0.8 }]} />);

    expect(cellAt(1, 0)?.color).toBe("rgb(43, 79, 120)"); // 30d 第一級，非 7d 第四級
    expect(screen.getByText("3.2")).toBeInTheDocument();
  });

  it("summarizes total hours and the peak slot in the aria-label", () => {
    render(<HeatmapChart data={mockData} />);

    expect(screen.getByRole("img").getAttribute("aria-label")).toBe(
      "開台時段熱力圖：總計 11.0 開台小時，最活躍時段為 週五 19:00 (4.5 小時)"
    );
  });

  // peak 用單格原值、不是同格累加後的值；格子顯示的則是累加值
  it("peaks on the largest single cell, not the accumulated slot", () => {
    render(
      <HeatmapChart
        data={[
          { dayOfWeek: 1, hour: 20, value: 2 },
          { dayOfWeek: 1, hour: 20, value: 2 },
          { dayOfWeek: 2, hour: 5, value: 3 },
        ]}
      />
    );

    expect(cellAt(1, 20)?.title).toBe("週一 20:00 - 4.0 小時");
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe(
      "開台時段熱力圖：總計 7.0 開台小時，最活躍時段為 週二 5:00 (3.0 小時)"
    );
  });

  it("keeps the first cell as peak on ties", () => {
    render(
      <HeatmapChart
        data={[
          { dayOfWeek: 1, hour: 20, value: 3 },
          { dayOfWeek: 2, hour: 5, value: 3 },
        ]}
      />
    );

    expect(screen.getByRole("img").getAttribute("aria-label")).toContain(
      "最活躍時段為 週一 20:00 (3.0 小時)"
    );
  });

  it("handles previous-day timezone shifts and sunday peak summaries", () => {
    // UTC-5：週日 04:00 UTC -> 週六 23:00 本地；週一 02:00 -> 週日 21:00
    jest.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(300);

    render(
      <HeatmapChart
        data={[
          { dayOfWeek: 0, hour: 4, value: 5 },
          { dayOfWeek: 1, hour: 2, value: 1 },
        ]}
      />
    );

    expect(cellAt(6, 23)?.title).toBe("週六 23:00 - 5.0 小時");
    expect(cellAt(0, 21)?.title).toBe("週日 21:00 - 1.0 小時");
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe(
      "開台時段熱力圖：總計 6.0 開台小時，最活躍時段為 週六 23:00 (5.0 小時)"
    );
  });

  // 半小時時區要先 round 再 wrap 跨日，否則 x.5 進位到 24 會丟格
  describe("half-hour timezone offsets", () => {
    const coloredCells = () => cellsByPosition().filter((cell) => cell.color !== EMPTY_COLOR);

    it("wraps 23.5 to the next day hour 0 instead of dropping it (UTC+5:30)", () => {
      jest.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-330);

      // 週一 18:00 UTC + 5.5 = 23.5 -> round 24 -> 週二 00:00
      render(<HeatmapChart data={[{ dayOfWeek: 1, hour: 18, value: 2 }]} />);

      expect(coloredCells()).toEqual([expect.objectContaining({ dayOfWeek: 2, hour: 0 })]);
    });

    it("keeps -0.5 on the same day hour 0 instead of dropping it (UTC-3:30)", () => {
      jest.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(210);

      // 週一 03:00 UTC - 3.5 = -0.5 -> round 0 -> 週一 00:00
      render(<HeatmapChart data={[{ dayOfWeek: 1, hour: 3, value: 2 }]} />);

      expect(coloredCells()).toEqual([expect.objectContaining({ dayOfWeek: 1, hour: 0 })]);
    });

    it("wraps Saturday late hours into Sunday (UTC+5:30)", () => {
      jest.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-330);

      // 週六 20:00 UTC + 5.5 = 25.5 -> round 26 -> 週日 02:00
      render(<HeatmapChart data={[{ dayOfWeek: 6, hour: 20, value: 2 }]} />);

      expect(coloredCells()).toEqual([expect.objectContaining({ dayOfWeek: 0, hour: 2 })]);
    });
  });

  it("uses an empty peak suffix when all heatmap values are zero", () => {
    render(<HeatmapChart data={[{ dayOfWeek: 1, hour: 10, value: 0 }]} />);

    expect(screen.getByRole("img").getAttribute("aria-label")).toBe(
      "開台時段熱力圖：總計 0.0 開台小時"
    );
  });

  // 入場動畫改 heatmap-cell class + --heatmap-delay 變數，
  // reduced-motion 才關得掉（原 inline animation 無法覆寫）
  it("每格帶 heatmap-cell 且 stagger delay 走 CSS 變數", () => {
    render(<HeatmapChart data={mockData} />);
    const cells = screen.getAllByRole("gridcell");
    expect(cells).toHaveLength(168);
    for (const cell of cells) {
      expect(cell).toHaveClass("heatmap-cell");
      expect((cell as HTMLElement).style.animation).toBe("");
    }
    expect((cells[0] as HTMLElement).style.getPropertyValue("--heatmap-delay")).toBe("0ms");
    expect((cells[25] as HTMLElement).style.getPropertyValue("--heatmap-delay")).toBe("250ms");
    expect((cells[167] as HTMLElement).style.getPropertyValue("--heatmap-delay")).toBe("1670ms");
  });

  // 色塊的時數只在滑鼠提示裡，role="img" 的子孫報讀也讀不到；
  // 表格是觸控、鍵盤與報讀取得每格時數的唯一途徑。
  describe("hours table", () => {
    const toggle = () => screen.getByRole("button", { name: "各時段時數表格" });
    const tableRows = () => {
      const table = screen.getByRole("table", { name: "各時段開台時數（單位：小時）" });
      return Array.from((table as HTMLTableElement).rows, (row) =>
        Array.from(row.cells, (cell) => cell.textContent)
      );
    };

    it("opens from the keyboard and lists the hours of every slot", async () => {
      const user = userEvent.setup();
      render(<HeatmapChart data={mockData} />);

      expect(toggle()).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("table")).not.toBeInTheDocument();

      await user.tab();
      expect(toggle()).toHaveFocus();
      await user.keyboard("{Enter}");

      expect(toggle()).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("table")).toHaveAttribute(
        "id",
        toggle().getAttribute("aria-controls")
      );
      const rows = tableRows();
      expect(rows).toHaveLength(25);
      expect(rows[0]).toEqual(["時段", "週一", "週二", "週三", "週四", "週五", "週六", "週日"]);
      expect(rows[15]).toEqual(["14:00", "0.0", "0.0", "0.0", "0.0", "0.0", "0.0", "1.0"]);
      expect(rows[20]).toEqual(["19:00", "0.0", "0.0", "0.0", "0.0", "4.5", "0.0", "0.0"]);
      expect(rows[21]).toEqual(["20:00", "3.5", "0.0", "0.0", "0.0", "0.0", "0.0", "0.0"]);
      expect(rows[22]).toEqual(["21:00", "0.0", "2.0", "0.0", "0.0", "0.0", "0.0", "0.0"]);
    });

    // 放進 figure 會被 role="img" 遮掉，報讀又讀不到
    it("stays outside the role=img figure and closes again on click", async () => {
      const user = userEvent.setup();
      render(<HeatmapChart data={mockData} />);

      await user.click(toggle());
      const figure = screen.getByRole("img");
      expect(figure).not.toContainElement(toggle());
      expect(figure).not.toContainElement(screen.getByRole("table"));

      await user.click(toggle());
      expect(toggle()).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
    });

    // 表格與色塊同源：換算到本地時區並累加同格，不可直接列後端 UTC 原值
    it("shows the same local, accumulated hours as the grid", async () => {
      jest.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(300);
      const user = userEvent.setup();
      render(
        <HeatmapChart
          data={[
            { dayOfWeek: 0, hour: 4, value: 2 },
            { dayOfWeek: 0, hour: 4, value: 2.5 },
          ]}
        />
      );

      await user.click(toggle());
      // UTC-5：週日 04:00 為本地週六 23:00
      expect(cellAt(6, 23)?.title).toBe("週六 23:00 - 4.5 小時");
      expect(tableRows()[24]).toEqual(["23:00", "0.0", "0.0", "0.0", "0.0", "0.0", "4.5", "0.0"]);
    });
  });

  it("uses the sunday index when sunday has the peak activity", () => {
    render(<HeatmapChart data={[{ dayOfWeek: 0, hour: 10, value: 5 }]} />);

    expect(screen.getByRole("img").getAttribute("aria-label")).toBe(
      "開台時段熱力圖：總計 5.0 開台小時，最活躍時段為 週日 10:00 (5.0 小時)"
    );
  });
});
