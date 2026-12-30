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

describe("PrivacyPolicyPage 收集同意的範圍", () => {
  // 後端只有觀看、聊天、追蹤清單與 Cheer 身分檢查收集同意；自己頻道的
  // 場次、影片剪輯、訂閱快照與 Bits 不檢查。政策寫成同意前全部暫停收集，
  // 或漏列這些資料，都與實際收集不符。
  const CHANNEL_DATA = ["開台場次", "公開影片與剪輯", "訂閱快照", "Bits"];

  it("收集項目列出實況主頻道資料，並寫明未同意與暫停期間仍會記錄", () => {
    render(<PrivacyPolicyPage />);
    const card = screen.getByRole("heading", { name: "實況主頻道資料" }).parentElement;
    const text = card?.textContent ?? "";

    for (const item of CHANNEL_DATA) {
      expect(text).toContain(item);
    }
    expect(text).toContain("尚未同意或暫停收集期間仍會記錄");
  });

  it("控制權列把同意前停收的範圍與仍會記錄的例外分開寫", () => {
    render(<PrivacyPolicyPage />);
    const row = screen.getByRole("row", { name: /^控制權/ });
    const [gated = "", exempt = ""] = (row.textContent ?? "").split("；您自己頻道的");

    expect(gated).toContain("不收集您的觀看時數、聊天互動與追蹤清單");
    expect(gated).toContain("Cheer 改以匿名記錄");
    expect(gated).not.toContain("我們暫停收集");
    for (const item of CHANNEL_DATA) {
      expect(gated).not.toContain(item);
      expect(exempt).toContain(item);
    }
    expect(exempt).toContain("仍會記錄");
  });
});
