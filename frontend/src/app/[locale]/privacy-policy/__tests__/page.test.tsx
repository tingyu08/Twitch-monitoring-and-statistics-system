import { render, screen } from "@testing-library/react";

import PrivacyPolicyPage from "../page";

describe("PrivacyPolicyPage 聯絡管道", () => {
  it("顯示可寄達的聯絡信箱 mailto 連結，不留佔位地址", () => {
    const { container } = render(<PrivacyPolicyPage />);
    const link = screen.getByRole("link", { name: "terryapp0815@gmail.com" });
    expect(link.getAttribute("href")).toBe(
      `mailto:terryapp0815@gmail.com?subject=${encodeURIComponent("隱私請求")}`
    );
    expect(container.textContent).not.toContain("example.com");
    // 從未登入者（例如贊助紀錄名稱）也要有管道可用
    expect(container.textContent).toContain("從未");
  });
});
