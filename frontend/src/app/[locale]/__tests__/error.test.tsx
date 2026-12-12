import { render, screen } from "@testing-library/react";

import ErrorBoundary from "../error";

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
