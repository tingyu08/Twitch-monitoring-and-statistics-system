import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DateRangePicker } from "../DateRangePicker";
import { reloadPage } from "@/lib/reload-page";

// 日曆 chunk 載入失敗（部署後舊 chunk 失效）：彈出層要顯示錯誤卡
// 與重新整理按鈕，不可只留空白方塊；Esc 仍可關閉彈出層。
jest.mock("next/dynamic", () => () => {
  const FailingDynamic = () => {
    throw new Error("Loading chunk failed");
  };
  return FailingDynamic;
});
jest.mock("@/lib/reload-page", () => ({
  reloadPage: jest.fn(),
}));
jest.mock("@/lib/report-client-error", () => ({
  reportClientError: jest.fn(),
}));

const mockReload = reloadPage as jest.Mock;

describe("viewer DateRangePicker chunk 失敗", () => {
  beforeEach(() => {
    mockReload.mockClear();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("打開彈出層顯示同尺寸錯誤卡，重新整理呼叫 reloadPage，Esc 可關閉", async () => {
    const user = userEvent.setup();
    render(<DateRangePicker onRangeSelect={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: "selectRange" }));
    const card = screen.getByRole("alert");
    expect(card).toHaveClass("h-[340px]", "w-[288px]", "max-w-[calc(100vw-50px)]");
    expect(screen.getByText("error.title")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "error.retry" }));
    expect(mockReload).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
