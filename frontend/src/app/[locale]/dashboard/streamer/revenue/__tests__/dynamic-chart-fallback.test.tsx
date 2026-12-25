import type { ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";

// 第 6 輪審查 ABQ：mock next/dynamic 為「chunk 永遠不到」，鎖三面板
// fallback 高 h-32（對齊 chunk 到達後內部 py-12 spinner，理由見
// page.tsx dynamic 定義處註解）；拿掉 loading 時 mock 回 null 即紅。
jest.mock("next/dynamic", () => (_loader: unknown, options?: { loading?: () => unknown }) => {
  const PendingDynamic = () => (options?.loading ? (options.loading() as ReactElement) : null);
  return PendingDynamic;
});

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ locale: "zh-TW" }),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("@/hooks/useApiErrorMessage", () => ({
  useApiErrorMessage: () => () => "error",
}));

import RevenuePage from "../page";

describe("ABQ dynamic chart fallback（revenue 頁）", () => {
  it("三個 tab 面板 fallback 皆 h-32", () => {
    render(<RevenuePage />);
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-32");

    fireEvent.click(screen.getByRole("button", { name: "subscriptions" }));
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-32");

    fireEvent.click(screen.getByRole("button", { name: "bits" }));
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-32");
  });
});
