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

describe("PrivacyPolicyPage 審計記錄揭露", () => {
  // 後端只在同意與變更隱私設定時寫入 IP/User-Agent，匯出與刪除帳號
  // 的稽核列沒有這兩項；文案不得再把它們列為會記錄 IP 的操作。
  it("只把 IP 與 User-Agent 歸給同意或變更隱私設定", () => {
    render(<PrivacyPolicyPage />);
    const card = screen.getByRole("heading", { name: "隱私操作審計記錄" }).parentElement;
    const text = card?.textContent ?? "";
    const [operations = "", ipDisclosure = ""] = text.split("；其中");

    expect(operations).toContain("匯出資料");
    expect(operations).toContain("刪除帳號");
    expect(operations).toContain("記錄操作類型與時間");
    expect(operations).not.toMatch(/IP|User-Agent/);
    expect(ipDisclosure).toMatch(
      /^只有同意或變更隱私設定時會另外記錄 IP 位址與瀏覽器 User-Agent。/
    );
  });
});
