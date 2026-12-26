import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { InteractionDetailModal } from "../InteractionDetailModal";
import type { InteractionBreakdown } from "@/lib/api/viewer";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const data = {
  chatMessages: 120,
  subscriptions: 10,
  cheers: 5,
  giftSubs: 3,
  raids: 2,
  totalBits: 500,
} as unknown as InteractionBreakdown;

function Harness() {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setIsOpen(true)}>
        opener
      </button>
      <InteractionDetailModal
        isOpen={isOpen}
        onClose={() => setIsOpen(false)}
        type="chat"
        data={data}
      />
    </>
  );
}

// 第 6 輪審查 AAN：遷移 DialogPanel 後的 dialog 語意與鍵盤行為
describe("InteractionDetailModal (AAN)", () => {
  it("exposes dialog semantics named by the interaction type", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));

    const dialog = screen.getByRole("dialog", { name: "stats.interactionModal.chatName" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    // ACH：bg-card 原無定義（透明）且深色僅白 10%，改不透明底；
    // 關閉鈕 bg-primary 同為無定義，改 purple-600/白字
    expect(dialog).toHaveClass("bg-white", "dark:bg-[#1a1b26]");
    expect(dialog.className).not.toContain("bg-card");
    // 原本 X 與 footer 都有 autoFocus、footer 後掛載勝出；遷移後鎖同一落點。
    const [, footerClose] = screen.getAllByRole("button", {
      name: "stats.interactionModal.close",
    });
    expect(footerClose).toHaveFocus();
    expect(footerClose).toHaveClass("bg-purple-600", "text-white", "hover:bg-purple-700");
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
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape", repeat: true });
    fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("traps Tab between the two close buttons", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const [iconClose, footerClose] = screen.getAllByRole("button", {
      name: "stats.interactionModal.close",
    });

    footerClose.focus();
    await user.tab();
    expect(iconClose).toHaveFocus();
    await user.tab({ shift: true });
    expect(footerClose).toHaveFocus();
  });

  it("closes on backdrop click", async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const backdrop = container.querySelector(".absolute.inset-0");
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop as Element);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
