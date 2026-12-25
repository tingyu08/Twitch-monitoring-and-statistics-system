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

  it("renders nothing for a single page", () => {
    const { container } = render(
      <ChannelPagination t={t} totalPages={1} effectivePage={1} onPageChange={jest.fn()} />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
