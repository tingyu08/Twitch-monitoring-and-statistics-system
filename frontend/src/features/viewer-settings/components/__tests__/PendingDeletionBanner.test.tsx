import { useRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { PendingDeletionBanner } from "../PendingDeletionBanner";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

function Harness({
  hasPendingDeletion = true,
  deletionActionInFlight = false,
  onCancelDeletion = jest.fn(),
}: {
  hasPendingDeletion?: boolean;
  deletionActionInFlight?: boolean;
  onCancelDeletion?: jest.Mock;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  return (
    <>
      <h1 ref={headingRef} tabIndex={-1}>
        settings title
      </h1>
      <button type="button">elsewhere</button>
      <PendingDeletionBanner
        deletionStatus={{ hasPendingDeletion, remainingDays: 3 }}
        deletionActionInFlight={deletionActionInFlight}
        onCancelDeletion={onCancelDeletion}
        fallbackFocusRef={headingRef}
      />
    </>
  );
}

/**
 * ADB：撤銷鈕送出中 aria-disabled+guard 保焦點；橫幅卸載（撤銷成功或
 * refresh 後已無 pending）且焦點在橫幅內時移往 h1，焦點已移走不搶。
 */
describe("PendingDeletionBanner (ADB)", () => {
  it("aria-disables the cancel button in flight, keeps focus, ignores clicks", async () => {
    const user = userEvent.setup();
    const onCancelDeletion = jest.fn();
    const { rerender } = render(<Harness onCancelDeletion={onCancelDeletion} />);
    const cancel = screen.getByRole("button", {
      name: "settings.pendingDeletion.cancelButton",
    });
    cancel.focus();
    rerender(<Harness deletionActionInFlight onCancelDeletion={onCancelDeletion} />);
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    expect(cancel).not.toBeDisabled();
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    await user.keyboard("{Enter}");
    expect(onCancelDeletion).not.toHaveBeenCalled();
    expect(cancel).toHaveFocus();
  });

  it("blocks Enter key repeat on the cancel button", () => {
    render(<Harness />);
    const cancel = screen.getByRole("button", {
      name: "settings.pendingDeletion.cancelButton",
    });
    expect(fireEvent.keyDown(cancel, { key: "Enter", repeat: true })).toBe(false);
  });

  it("moves focus to the heading when the banner unmounts with focus inside", () => {
    const { rerender } = render(<Harness />);
    screen.getByRole("button", { name: "settings.pendingDeletion.cancelButton" }).focus();
    rerender(<Harness hasPendingDeletion={false} />);
    expect(screen.getByRole("heading", { name: "settings title" })).toHaveFocus();
  });

  it("does not steal focus when focus already left the banner", () => {
    const { rerender } = render(<Harness />);
    const elsewhere = screen.getByRole("button", { name: "elsewhere" });
    elsewhere.focus();
    rerender(<Harness hasPendingDeletion={false} />);
    expect(elsewhere).toHaveFocus();
  });
});
