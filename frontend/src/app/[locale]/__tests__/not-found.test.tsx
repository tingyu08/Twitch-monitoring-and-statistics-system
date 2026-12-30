import { render, screen } from "@testing-library/react";

import NotFound from "../not-found";

// not-found 原無頁面測試且缺 main 地標。
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "zh-TW",
}));

describe("NotFound", () => {
  it("renders a single main landmark containing the 404 heading", () => {
    render(<NotFound />);
    expect(screen.getByRole("main")).toContainElement(
      screen.getByRole("heading", { level: 1, name: "404" })
    );
    // 描述 gray-500 疊 gray-900 僅 3.67:1，改 gray-400（6.82）
    expect(screen.getByText("notFoundDescription")).toHaveClass("text-gray-400");
    expect(screen.getByText("notFoundDescription")).not.toHaveClass("text-gray-500");
  });

  it("links back to the localized home page", () => {
    render(<NotFound />);
    expect(screen.getByRole("link", { name: "home" })).toHaveAttribute("href", "/zh-TW");
  });
});
