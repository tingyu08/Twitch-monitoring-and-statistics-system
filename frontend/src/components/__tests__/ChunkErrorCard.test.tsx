import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ChunkErrorCard } from "../ChunkErrorCard";
import { ChunkErrorDialog } from "../ChunkErrorDialog";
import { reloadPage } from "@/lib/reload-page";

jest.mock("@/lib/reload-page", () => ({
  reloadPage: jest.fn(),
}));

const mockReload = reloadPage as jest.Mock;

describe("ChunkErrorCard / ChunkErrorDialog", () => {
  beforeEach(() => {
    mockReload.mockClear();
  });

  it("錯誤卡預設標題 error.title、重新整理按鈕呼叫 reloadPage", async () => {
    const user = userEvent.setup();
    render(<ChunkErrorCard className="h-[340px] w-[288px]" />);
    const card = screen.getByRole("alert");
    expect(card).toHaveClass("h-[340px]", "w-[288px]");
    expect(screen.getByText("error.title")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "error.retry" }));
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it("錯誤對話框可按關閉鈕與 Esc 關閉，重新整理呼叫 reloadPage", async () => {
    const user = userEvent.setup();
    const onClose = jest.fn();
    render(<ChunkErrorDialog title="error.title" onClose={onClose} />);
    expect(screen.getByRole("dialog", { name: "error.title" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "error.retry" }));
    expect(mockReload).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "common.close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
