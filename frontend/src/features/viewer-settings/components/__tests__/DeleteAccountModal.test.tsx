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

  // 焦點在取消時；若焦點原在刪除鈕，disabled 後真瀏覽器焦點掉 body、
  // Esc/Tab 進不了 panel（既有問題，jsdom 不模擬，列殘餘）。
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
});
