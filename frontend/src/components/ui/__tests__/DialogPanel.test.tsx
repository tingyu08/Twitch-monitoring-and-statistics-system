import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DialogPanel } from "../DialogPanel";

// 第 6 輪審查 AAS：聚焦元素被 disabled/移除後焦點掉 body，Esc/Tab
// 進不了 panel 的焦點守衛（stack 最上層 + document capture + render 後
// 拉回 panel 本身）。
function Harness({ onClose = jest.fn() }: { onClose?: jest.Mock }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        opener
      </button>
      {open && (
        <DialogPanel
          ariaLabel="panel"
          onClose={() => {
            onClose();
            setOpen(false);
          }}
        >
          <button type="button">first</button>
          <button type="button">last</button>
        </DialogPanel>
      )}
    </>
  );
}

describe("DialogPanel focus guard (AAS)", () => {
  it("closes on Escape when focus dropped to body", async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    render(<Harness onClose={onClose} />);
    await user.click(screen.getByRole("button", { name: "opener" }));
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("pulls Tab and Shift+Tab from body into the panel", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "opener" }));
    (document.activeElement as HTMLElement).blur();

    await user.tab();
    expect(screen.getByRole("button", { name: "first" })).toHaveFocus();

    (document.activeElement as HTMLElement).blur();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "last" })).toHaveFocus();
  });

  it("does not close on Escape repeat or IME composing from body", async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    render(<Harness onClose={onClose} />);
    await user.click(screen.getByRole("button", { name: "opener" }));
    (document.activeElement as HTMLElement).blur();

    fireEvent.keyDown(document.body, { key: "Escape", repeat: true });
    fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closes via capture even if the background element stops propagation", async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    render(
      <>
        <button type="button" onKeyDown={(e) => e.stopPropagation()}>
          background
        </button>
        <DialogPanel ariaLabel="panel" onClose={onClose}>
          <button type="button">inside</button>
        </DialogPanel>
      </>
    );
    screen.getByRole("button", { name: "background" }).focus();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close when an inner handler stops Escape (game search pattern)", async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    render(
      <DialogPanel ariaLabel="panel" onClose={onClose}>
        <div
          onKeyDown={(e) => {
            if (e.key === "Escape") e.stopPropagation();
          }}
        >
          <button type="button">search-result</button>
        </div>
      </DialogPanel>
    );
    screen.getByRole("button", { name: "search-result" }).focus();
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("only the top sibling panel reacts, then the outer one", async () => {
    const user = userEvent.setup();
    const outerClose = jest.fn();
    const innerClose = jest.fn();
    function Nested() {
      const [innerOpen, setInnerOpen] = useState(true);
      return (
        <>
          <DialogPanel ariaLabel="outer" onClose={outerClose}>
            <button type="button">outer-btn</button>
          </DialogPanel>
          {innerOpen && (
            <DialogPanel
              ariaLabel="inner"
              onClose={() => {
                innerClose();
                setInnerOpen(false);
              }}
            >
              <button type="button">inner-btn</button>
            </DialogPanel>
          )}
        </>
      );
    }
    render(<Nested />);
    (document.activeElement as HTMLElement).blur();
    await user.keyboard("{Escape}");
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();

    (document.activeElement as HTMLElement).blur();
    await user.keyboard("{Escape}");
    expect(outerClose).toHaveBeenCalledTimes(1);
  });

  it("pulls focus back to the panel itself when the focused button becomes disabled", () => {
    const { rerender } = render(
      <DialogPanel ariaLabel="panel" onClose={jest.fn()}>
        <button type="button">cancel</button>
        <button type="button">confirm</button>
      </DialogPanel>
    );
    const confirm = screen.getByRole("button", { name: "confirm" });
    confirm.focus();
    expect(confirm).toHaveFocus();

    rerender(
      <DialogPanel ariaLabel="panel" onClose={jest.fn()}>
        <button type="button">cancel</button>
        <button type="button" disabled>
          confirm
        </button>
      </DialogPanel>
    );
    // 拉回 panel 本身而非 cancel：長按 Enter repeat 不會誤觸取消
    expect(screen.getByRole("dialog")).toHaveFocus();
    expect(screen.getByRole("button", { name: "cancel" })).not.toHaveFocus();
  });

  it("pulls focus back to the panel when the focused element is removed", () => {
    const { rerender } = render(
      <DialogPanel ariaLabel="panel" onClose={jest.fn()}>
        <button type="button">close</button>
        <button type="button">retry</button>
      </DialogPanel>
    );
    screen.getByRole("button", { name: "retry" }).focus();

    rerender(
      <DialogPanel ariaLabel="panel" onClose={jest.fn()}>
        <button type="button">close</button>
        <div>loading</div>
      </DialogPanel>
    );
    expect(screen.getByRole("dialog")).toHaveFocus();
  });

  it("uses the latest onClose after rerender", async () => {
    const user = userEvent.setup();
    const firstClose = jest.fn();
    const secondClose = jest.fn();
    const { rerender } = render(
      <DialogPanel ariaLabel="panel" onClose={firstClose}>
        <button type="button">inside</button>
      </DialogPanel>
    );
    rerender(
      <DialogPanel ariaLabel="panel" onClose={secondClose}>
        <button type="button">inside</button>
      </DialogPanel>
    );
    (document.activeElement as HTMLElement).blur();
    await user.keyboard("{Escape}");
    expect(firstClose).not.toHaveBeenCalled();
    expect(secondClose).toHaveBeenCalledTimes(1);
  });

  it("does not react after unmount", async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    const { unmount } = render(
      <DialogPanel ariaLabel="panel" onClose={onClose}>
        <button type="button">inside</button>
      </DialogPanel>
    );
    unmount();
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
  });
});
