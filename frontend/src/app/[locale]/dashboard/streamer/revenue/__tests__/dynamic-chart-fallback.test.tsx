import type { ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";

// 第 6 輪審查 ABQ：mock next/dynamic 為「chunk 永遠不到」，鎖三面板
// fallback 高 h-32（對齊 chunk 到達後內部 py-12 spinner，理由見
// page.tsx dynamic 定義處註解）；拿掉 loading 時 mock 回 null 即紅。
// ABX：mockChunkFails=true 時模擬 chunk 載入失敗（render throw），
// 驗局部 error boundary 接住、不冒泡整頁。
let mockChunkFails = false;
jest.mock("next/dynamic", () => (_loader: unknown, options?: { loading?: () => unknown }) => {
  const PendingDynamic = () => {
    if (mockChunkFails) throw new Error("Loading chunk failed");
    return options?.loading ? (options.loading() as ReactElement) : null;
  };
  return PendingDynamic;
});

beforeEach(() => {
  mockChunkFails = false;
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ locale: "zh-TW" }),
  useRouter: () => ({ push: jest.fn() }),
}));
// ACQ：頁面經 StreamerAuthGate 讀 auth；session 穩定 ref、預設
// streamer 讓內容直接掛載（不 mock 會載入真 AuthContext 與
// queryClient，與本檔 react-query mock 衝突）。
jest.mock("@/features/auth/AuthContext", () => {
  const session = {
    user: { role: "streamer", streamerId: "s1", twitchUserId: "1", displayName: "S" },
    loading: false,
    authUnknown: false,
    logout: jest.fn(),
  };
  return { useAuthSession: () => session };
});
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn(), removeQueries: jest.fn() }),
}));
jest.mock("@/hooks/useApiErrorMessage", () => ({
  useApiErrorMessage: () => () => "error",
}));

import RevenuePage from "../page";

describe("ABQ dynamic chart fallback（revenue 頁）", () => {
  it("三個 tab 面板 fallback 皆 h-32", () => {
    render(<RevenuePage />);
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-32");
    // ACD：寫死深底頁 main 帶 dark，共用元件 dark: token 淺色主題也生效
    const main = screen.getByRole("main");
    expect(main).toHaveClass("dark");
    expect(screen.getByText("loading").closest(".dark")).toBe(main);

    fireEvent.click(screen.getByRole("button", { name: "subscriptions" }));
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-32");

    fireEvent.click(screen.getByRole("button", { name: "bits" }));
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-32");
  });

  // ABX：三面板各包各的 boundary，chunk 失敗錯誤卡同 h-32、
  // 切分頁不殘留上一分頁的錯誤狀態（新分頁重新判定）
  it("chunk 失敗時三個 tab 面板各自顯示 h-32 錯誤卡", () => {
    mockChunkFails = true;
    render(<RevenuePage />);
    expect(screen.getByRole("alert")).toHaveClass("h-32");

    fireEvent.click(screen.getByRole("button", { name: "subscriptions" }));
    expect(screen.getByRole("alert")).toHaveClass("h-32");

    fireEvent.click(screen.getByRole("button", { name: "bits" }));
    expect(screen.getByRole("alert")).toHaveClass("h-32");
    // 頁首/分頁按鈕仍在，未整頁掛掉
    expect(screen.getByRole("button", { name: "overview" })).toBeInTheDocument();
  });
});
