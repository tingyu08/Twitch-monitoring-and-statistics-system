import { fireEvent, render, screen } from "@testing-library/react";

import { ChannelPagination } from "../ChannelPagination";

const t = (key: string) => key;

// ABO：目前頁碼鈕以 aria-current="page" 標示（導覽語意），不只靠紫底顏色；
// 非目前頁完全沒有該屬性，換頁後標記跟著移動。
describe("ChannelPagination", () => {
  it("marks only the current page with aria-current and moves it on rerender (ABO)", () => {
    const onPageChange = jest.fn();
    const { rerender } = render(
      <ChannelPagination t={t} totalPages={5} effectivePage={2} onPageChange={onPageChange} />
    );

    expect(screen.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
    for (const page of ["1", "3", "4", "5"]) {
      expect(screen.getByRole("button", { name: page })).not.toHaveAttribute("aria-current");
    }

    rerender(
      <ChannelPagination t={t} totalPages={5} effectivePage={4} onPageChange={onPageChange} />
    );
    expect(screen.getByRole("button", { name: "4" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "2" })).not.toHaveAttribute("aria-current");

    fireEvent.click(screen.getByRole("button", { name: "3" }));
    expect(onPageChange).toHaveBeenCalledWith(3);
  });

  it("ACD：非目前頁鈕淺色 purple-800/白底（裸 purple-300 約 1.6:1）", () => {
    render(<ChannelPagination t={t} totalPages={20} effectivePage={10} onPageChange={jest.fn()} />);
    const btn = screen.getByRole("button", { name: "9" });
    expect(btn).toHaveClass(
      "text-purple-800",
      "dark:text-purple-200",
      "bg-white/50",
      "dark:bg-white/10"
    );
    expect(btn).not.toHaveClass("text-purple-300");
    const ellipsis = screen.getAllByText("...")[0];
    expect(ellipsis).toHaveClass("text-purple-700", "dark:text-purple-200");
    expect(ellipsis).not.toHaveClass("dark:text-purple-300/50");
    expect(ellipsis).not.toHaveClass("text-purple-300/50");
  });

  it("renders nothing for a single page", () => {
    const { container } = render(
      <ChannelPagination t={t} totalPages={1} effectivePage={1} onPageChange={jest.fn()} />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
