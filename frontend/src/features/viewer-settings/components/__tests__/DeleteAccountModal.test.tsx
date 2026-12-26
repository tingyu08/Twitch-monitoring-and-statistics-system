import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DeleteAccountModal } from "../DeleteAccountModal";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

function Harness({
  deletionActionInFlight = false,
  onConfirmDelete = jest.fn(),
}: {
  deletionActionInFlight?: boolean;
  onConfirmDelete?: jest.Mock;
}) {
  const [show, setShow] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setShow(true)}>
        opener
      </button>
      <DeleteAccountModal
        showDeleteModal={show}
        deletionActionInFlight={deletionActionInFlight}
        onClose={() => setShow(false)}
        onConfirmDelete={onConfirmDelete}
      />
    </>
  );
}

// 第 6 輪審查 AAN：遷移 DialogPanel 後的 alertdialog 語意與鍵盤行為。
// 破壞性確認：初始焦點必須在取消，Enter 絕不能誤觸刪除。
describe("DeleteAccountModal (AAN)", () => {
  it("exposes alertdialog semantics described by the warning text", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));

    const dialog = screen.getByRole("alertdialog", { name: "settings.deleteModal.title" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const describedBy = dialog.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const description = document.getElementById(describedBy as string);
    expect(description).toHaveTextContent("settings.deleteModal.warning");
    expect(description).toHaveTextContent("settings.deleteModal.point1");
    expect(description).toHaveTextContent("settings.deleteModal.point2");
    expect(description).toHaveTextContent("settings.deleteModal.point3");
  });

  it("focuses cancel on open so Enter cannot trigger deletion", async () => {
    const user = userEvent.setup();
    const onConfirmDelete = jest.fn();
    render(<Harness onConfirmDelete={onConfirmDelete} />);

    await user.click(screen.getByRole("button", { name: "opener" }));

    const cancel = screen.getByRole("button", { name: "common.cancel" });
    const confirm = screen.getByRole("button", {
      name: "settings.deleteModal.confirmButton",
    });
    expect(cancel).toHaveFocus();
    expect(confirm).not.toHaveFocus();

    await user.keyboard("{Enter}");
    expect(onConfirmDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("Escape cancels and restores focus to the opener", async () => {
    const user = userEvent.setup();
    const onConfirmDelete = jest.fn();
    render(<Harness onConfirmDelete={onConfirmDelete} />);

    const opener = screen.getByRole("button", { name: "opener" });
    await user.click(opener);
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onConfirmDelete).not.toHaveBeenCalled();
    expect(opener).toHaveFocus();
  });

  it("does not close on Escape repeat or while IME composing", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const cancel = screen.getByRole("button", { name: "common.cancel" });
    fireEvent.keyDown(cancel, { key: "Escape", repeat: true });
    fireEvent.keyDown(cancel, { key: "Escape", isComposing: true });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("traps Tab between cancel and confirm", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const cancel = screen.getByRole("button", { name: "common.cancel" });
    const confirm = screen.getByRole("button", {
      name: "settings.deleteModal.confirmButton",
    });

    expect(cancel).toHaveFocus();
    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
  });

  // ADB：確認鈕送出中 aria-disabled 保焦點且留在 Tab 循環（原生
  // disabled 會掉焦點）；取消維持可用（ACU 送出中關閉走頁面橫幅）。
  it("aria-disables confirm in flight, keeps it in Tab order, cancel still closes", async () => {
    const user = userEvent.setup();
    render(<Harness deletionActionInFlight />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    // ADG：送出中取消鈕只關對話框，文案改 common.close
    const cancel = screen.getByRole("button", { name: "common.close" });
    const confirm = screen.getByRole("button", {
      name: "settings.deleteModal.confirmButton",
    });
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).not.toBeDisabled();
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(confirm).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.click(cancel);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("does not close on overlay click", async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const overlay = container.querySelector(".fixed.inset-0");
    expect(overlay).not.toBeNull();
    fireEvent.click(overlay as Element);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  // ADB：焦點在確認鈕送出後 aria-disabled，焦點留在原鈕（不再靠 AAS
  // 守衛拉回 panel）；guard 擋重複送出、長按 Enter repeat 擋 keydown，
  // 完成後 repeat 不會重複 POST。
  it("keeps focus on confirm in flight and ignores repeat submission", async () => {
    const user = userEvent.setup();
    function InFlightHarness() {
      const [inFlight, setInFlight] = useState(false);
      const [confirmCount, setConfirmCount] = useState(0);
      return (
        <>
          <span data-testid="confirm-count">{confirmCount}</span>
          <DeleteAccountModal
            showDeleteModal
            deletionActionInFlight={inFlight}
            onClose={jest.fn()}
            onConfirmDelete={() => {
              setConfirmCount((n) => n + 1);
              setInFlight(true);
            }}
          />
        </>
      );
    }
    render(<InFlightHarness />);
    const confirm = screen.getByRole("button", {
      name: "settings.deleteModal.confirmButton",
    });
    confirm.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("confirm-count")).toHaveTextContent("1");
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).not.toBeDisabled();
    expect(confirm).toHaveFocus();

    // 送出中再按 Enter/click 不重複刪除；repeat keydown 被擋
    await user.keyboard("{Enter}");
    fireEvent.click(confirm);
    expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
    expect(screen.getByTestId("confirm-count")).toHaveTextContent("1");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  // ADG：取消鈕擋 Enter repeat（入口長按 Enter 開框、焦點移來本鈕，
  // repeat 會立刻關掉）；送出中文案改「關閉」且同一節點不掉焦點，
  // 失敗 refresh 完（inFlight 落下）變回「取消」。
  it("blocks Enter repeat on cancel and relabels it close while in flight", () => {
    function RelabelHarness() {
      const [inFlight, setInFlight] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setInFlight((v) => !v)}>
            toggle-flight
          </button>
          <DeleteAccountModal
            showDeleteModal
            deletionActionInFlight={inFlight}
            onClose={jest.fn()}
            onConfirmDelete={jest.fn()}
          />
        </>
      );
    }
    render(<RelabelHarness />);
    const cancel = screen.getByRole("button", { name: "common.cancel" });
    expect(fireEvent.keyDown(cancel, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(cancel, { key: "Enter", repeat: false })).toBe(true);
    cancel.focus();
    fireEvent.click(screen.getByRole("button", { name: "toggle-flight" }));
    const close = screen.getByRole("button", { name: "common.close" });
    expect(close).toBe(cancel);
    expect(close).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "toggle-flight" }));
    expect(screen.getByRole("button", { name: "common.cancel" })).toBe(cancel);
  });
});
