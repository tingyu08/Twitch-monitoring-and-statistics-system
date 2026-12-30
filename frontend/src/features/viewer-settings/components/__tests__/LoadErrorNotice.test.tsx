import { fireEvent, render, screen } from "@testing-library/react";

import { LoadErrorNotice } from "../LoadErrorNotice";

function notice(retrying: boolean, onRetry = jest.fn()) {
  return (
    <LoadErrorNotice
      message="load failed"
      onRetry={onRetry}
      retrying={retrying}
      className="text-sm"
    />
  );
}

describe("LoadErrorNotice", () => {
  it("說明失敗並可重試", () => {
    const onRetry = jest.fn();
    render(notice(false, onRetry));

    expect(screen.getByRole("alert")).toHaveTextContent("load failed");
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("重試中擋重複觸發且不失焦，文字保留但不重播舊錯誤", () => {
    const onRetry = jest.fn();
    const { rerender } = render(notice(false, onRetry));
    const button = screen.getByRole("button", { name: "retry" });
    button.focus();

    rerender(notice(true, onRetry));
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveTextContent("loading");
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(onRetry).not.toHaveBeenCalled();
    expect(screen.getByText("load failed")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // 文字相同時節點不換就不會重播，使用者按了重試卻聽不到結果
  it("重試再失敗時重掛節點重新播報", () => {
    const { rerender } = render(notice(false));
    const firstAlert = screen.getByRole("alert");

    rerender(notice(true));
    rerender(notice(false));
    expect(screen.getByRole("alert")).not.toBe(firstAlert);
  });
});
