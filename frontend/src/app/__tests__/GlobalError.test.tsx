import { renderToStaticMarkup } from "react-dom/server";
import { fireEvent, render, screen } from "@testing-library/react";

import { reloadPage } from "@/lib/reload-page";

import GlobalError from "../global-error";

jest.mock("@/lib/reload-page", () => ({
  reloadPage: jest.fn(),
}));

// 第 6 輪審查 DW O4：production 顯示 digest 方便回報，但不顯示 error.message
describe("GlobalError", () => {
  const env = process.env as Record<string, string | undefined>;
  const originalNodeEnv = env.NODE_ENV;

  afterEach(() => {
    env.NODE_ENV = originalNodeEnv;
  });

  function renderWith(nodeEnv: string): string {
    env.NODE_ENV = nodeEnv;
    const error = Object.assign(new Error("db password leaked in message"), {
      digest: "digest-123",
    });
    return renderToStaticMarkup(<GlobalError error={error} reset={jest.fn()} />);
  }

  it("shows the digest but hides the message in production", () => {
    const html = renderWith("production");
    expect(html).toContain("Error ID: digest-123");
    expect(html).not.toContain("db password leaked in message");
    // VV（ERR-4）：無 NEXT_LOCALE cookie 時預設中文，不再純英文
    expect(html).toContain("發生錯誤，請稍後再試");
    // ZZ：唯一 main 地標且含 h1 與重試按鈕
    const doc = new DOMParser().parseFromString(html, "text/html");
    const mains = doc.querySelectorAll("main");
    expect(mains).toHaveLength(1);
    expect(mains[0].querySelector("h1")?.textContent).toBe("500");
    expect(mains[0].querySelector("button")).not.toBeNull();
  });

  it("shows the message in development", () => {
    const html = renderWith("development");
    expect(html).toContain("db password leaked in message");
    expect(html).toContain("Error ID: digest-123");
  });
});

// ACB：按鈕一律整頁 reload、不呼叫 reset（chunk 失敗 reset 無效）
describe("GlobalError reload (ACB)", () => {
  it("點重新整理呼叫 reloadPage、不呼叫 reset", () => {
    // render <html> 進測試容器會觸發 React DOM nesting 警告，抑制之
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const reset = jest.fn();
    render(<GlobalError error={new Error("Loading chunk failed")} reset={reset} />);
    fireEvent.click(screen.getByRole("button", { name: "重新整理" }));
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
