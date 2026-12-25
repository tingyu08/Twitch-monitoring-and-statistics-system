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

  // 焦點在取消時；焦點原在刪除鈕的 disabled 掉焦點由 AAS 守衛接（見下）。
  it("keeps Tab on cancel while deletion is in flight (confirm disabled, focus on cancel)", async () => {
    const user = userEvent.setup();
    render(<Harness deletionActionInFlight />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const cancel = screen.getByRole("button", { name: "common.cancel" });
    expect(
      screen.getByRole("button", { name: "settings.deleteModal.confirmButton" })
    ).toBeDisabled();
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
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

  // AAS：焦點在刪除鈕送出後鈕 disabled，守衛拉回 panel 本身，
  // Esc 仍可關、長按 Enter repeat 不誤觸取消也不重複刪除。
  it("pulls focus to the panel when confirm becomes disabled in flight", async () => {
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
    expect(confirm).toBeDisabled();
    expect(screen.getByRole("alertdialog")).toHaveFocus();
    expect(screen.getByRole("button", { name: "common.cancel" })).not.toHaveFocus();

    // 長按 Enter 的 repeat 落在 panel，不重複刪除、不誤觸取消關閉
    fireEvent.keyDown(document.activeElement as Element, { key: "Enter", repeat: true });
    fireEvent.keyDown(document.activeElement as Element, { key: "Enter", repeat: true });
    expect(screen.getByTestId("confirm-count")).toHaveTextContent("1");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });
});
