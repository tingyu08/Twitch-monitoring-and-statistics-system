import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DaySessionsDialog } from "../DaySessionsDialog";
import type { ViewerTrendPoint } from "@/lib/api/viewer";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const sessions = [
  {
    date: "2026-03-10T02:00:00.000Z",
    title: "Morning stream",
    avgViewers: 100,
    peakViewers: 200,
    durationHours: 2.5,
    category: "Just Chatting",
  },
  {
    date: "2026-03-10T12:00:00.000Z",
    title: "Evening stream",
    avgViewers: 300,
    peakViewers: 400,
    durationHours: 3,
    category: null,
  },
] as unknown as ViewerTrendPoint[];

function Harness({ onSelectSession = jest.fn() }: { onSelectSession?: jest.Mock }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        opener
      </button>
      <DaySessionsDialog
        open={open}
        onOpenChange={setOpen}
        date="2026-03-10"
        sessions={sessions}
        onSelectSession={onSelectSession}
      />
    </>
  );
}

// 遷移 DialogPanel 後的 dialog 語意與鍵盤行為
describe("DaySessionsDialog (AAN)", () => {
  it("exposes dialog semantics and focuses the close button on open", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));

    const dialog = screen.getByRole("dialog", { name: "charts.daySessionsTitle" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("button", { name: "common.close" })).toHaveFocus();
  });

  it("Escape closes and restores focus to the opener", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const opener = screen.getByRole("button", { name: "opener" });
    await user.click(opener);
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("does not close on Escape repeat or while IME composing", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const close = screen.getByRole("button", { name: "common.close" });
    fireEvent.keyDown(close, { key: "Escape", repeat: true });
    fireEvent.keyDown(close, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("traps Tab within the dialog", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const close = screen.getByRole("button", { name: "common.close" });
    const lastSession = screen.getByRole("button", { name: /Evening stream/ });

    // 焦點在第一個（X）Shift+Tab 循環到最後一場；再 Tab 循環回 X。
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(lastSession).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
  });

  it("closes on overlay click but not on clicks inside the panel", async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);

    const opener = screen.getByRole("button", { name: "opener" });
    await user.click(opener);
    await user.click(screen.getByText(/charts\.daySessionsDesc/));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const overlay = container.querySelector(".fixed.inset-0");
    expect(overlay).not.toBeNull();
    await user.click(overlay as Element);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("reports the selected session", async () => {
    const user = userEvent.setup();
    const onSelectSession = jest.fn();
    render(<Harness onSelectSession={onSelectSession} />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    await user.click(screen.getByRole("button", { name: /Morning stream/ }));
    expect(onSelectSession).toHaveBeenCalledWith(sessions[0]);
  });

  // 壞 session.date 印 "-" 不印 NaN:NaN
  it("shows dash instead of NaN time for a bad session date", async () => {
    const user = userEvent.setup();
    render(
      <DaySessionsDialog
        open
        onOpenChange={jest.fn()}
        date="2026-03-10"
        sessions={[{ ...sessions[0]!, date: "not-a-date" }]}
        onSelectSession={jest.fn()}
      />
    );
    expect(screen.getByText("Morning stream")).toBeInTheDocument();
    expect(screen.getByText("-")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("NaN");
    await user.keyboard("{Escape}");
  });

  // 標題是 UTC 日期、場次是當地時間：台北 12/30 凌晨 1 點開的台列在
  // 12-29 底下，場次不帶日期會被當成 12/29 凌晨
  it("marks the day as UTC and shows each stream's local date with its time", () => {
    const taipei = (date: Date) => new Date(date.getTime() + 8 * 60 * 60 * 1000);
    jest.spyOn(Date.prototype, "getMonth").mockImplementation(function (this: Date) {
      return taipei(this).getUTCMonth();
    });
    jest.spyOn(Date.prototype, "getDate").mockImplementation(function (this: Date) {
      return taipei(this).getUTCDate();
    });
    jest.spyOn(Date.prototype, "getHours").mockImplementation(function (this: Date) {
      return taipei(this).getUTCHours();
    });
    jest.spyOn(Date.prototype, "getMinutes").mockImplementation(function (this: Date) {
      return taipei(this).getUTCMinutes();
    });
    try {
      render(
        <DaySessionsDialog
          open
          onOpenChange={jest.fn()}
          date="2026-12-29"
          sessions={[{ ...sessions[0]!, date: "2026-12-29T17:05:00.000Z" }]}
          onSelectSession={jest.fn()}
        />
      );
      expect(screen.getByText("12/30 01:05")).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: "charts.utcDate charts.daySessionsTitle" })
      ).toBeInTheDocument();
    } finally {
      jest.restoreAllMocks();
    }
  });

  // 沒有採樣時數值欄的 0 是佔位，印成 0 會被讀成沒有人看
  it("shows not sampled instead of 0 viewers for a stream without viewer samples", () => {
    const zero = { ...sessions[0]!, avgViewers: 0, peakViewers: 0 };
    render(
      <DaySessionsDialog
        open
        onOpenChange={jest.fn()}
        date="2026-03-10"
        sessions={[
          { ...zero, title: "Unsampled stream", hasViewerSamples: false },
          { ...zero, title: "Empty stream", hasViewerSamples: true },
          { ...zero, title: "Legacy stream" },
        ]}
        onSelectSession={jest.fn()}
      />
    );
    const unsampled = screen.getByRole("button", { name: /Unsampled stream/ });
    expect(unsampled).toHaveTextContent("charts.avgViewers: charts.notSampled");
    expect(unsampled).toHaveTextContent("charts.peakViewers: charts.notSampled");
    // 真的 0 人與舊後端（沒有這個欄位）照常顯示數字
    for (const name of [/Empty stream/, /Legacy stream/]) {
      const row = screen.getByRole("button", { name });
      expect(row).toHaveTextContent("charts.avgViewers: 0");
      expect(row).toHaveTextContent("charts.peakViewers: 0");
    }
  });
});
