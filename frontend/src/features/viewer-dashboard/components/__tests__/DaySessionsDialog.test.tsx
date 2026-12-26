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

// 第 6 輪審查 AAN：遷移 DialogPanel 後的 dialog 語意與鍵盤行為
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

  // ADJ：壞 session.date 印 "-" 不印 NaN:NaN
  it("shows dash instead of NaN time for a bad session date", async () => {
    const user = userEvent.setup();
    render(
      <DaySessionsDialog
        open
        onOpenChange={jest.fn()}
        date="2026-03-10"
        sessions={[{ ...sessions[0], date: "not-a-date" }]}
        onSelectSession={jest.fn()}
      />
    );
    expect(screen.getByText("Morning stream")).toBeInTheDocument();
    expect(screen.getByText("-")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("NaN");
    await user.keyboard("{Escape}");
  });
});
