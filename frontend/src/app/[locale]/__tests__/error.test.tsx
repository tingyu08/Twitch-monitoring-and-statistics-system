import { fireEvent, render, screen } from "@testing-library/react";

import { reloadPage } from "@/lib/reload-page";

import ErrorBoundary from "../error";

jest.mock("@/lib/reload-page", () => ({
  reloadPage: jest.fn(),
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (_key: string, values?: { defaultValue?: string }) =>
    values?.defaultValue ?? _key,
}));

// 第 6 輪審查 DW O4：production 顯示 digest 方便回報，但不顯示 error.message
describe("[locale] error boundary", () => {
  const env = process.env as Record<string, string | undefined>;
  const originalNodeEnv = env.NODE_ENV;

  afterEach(() => {
    env.NODE_ENV = originalNodeEnv;
  });

  function renderWith(nodeEnv: string) {
    env.NODE_ENV = nodeEnv;
    const error = Object.assign(new Error("internal detail"), { digest: "digest-456" });
    render(<ErrorBoundary error={error} reset={jest.fn()} />);
  }

  it("shows the digest but hides the message in production", () => {
    renderWith("production");
    expect(screen.getByText("Error ID: digest-456")).toBeInTheDocument();
    expect(screen.queryByText("internal detail")).not.toBeInTheDocument();
  });

  it("shows the message in development", () => {
    renderWith("development");
    expect(screen.getByText("internal detail")).toBeInTheDocument();
    expect(screen.getByText("Error ID: digest-456")).toBeInTheDocument();
  });
});

// ACB：主按鈕一律整頁 reload（chunk 失敗時 reset 只再 throw
// 模組層快取的 rejection、畫面不動），不呼叫 Next 的 reset。
describe("[locale] error boundary reload (ACB)", () => {
  it("點重新整理呼叫 reloadPage、不呼叫 reset", () => {
    const reset = jest.fn();
    render(<ErrorBoundary error={new Error("Loading chunk failed")} reset={reset} />);
    fireEvent.click(screen.getByRole("button", { name: "重新整理" }));
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });
});
