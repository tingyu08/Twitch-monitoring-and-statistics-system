import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import ViewerConsentPage from "../page";
import { useAuthSession } from "@/features/auth/AuthContext";
import { HttpClientError } from "@/lib/api/httpClient";

// 第 6 輪審查 WD（TEST-5）：同意頁原無頁面測試。只鎖現行行為、不改
// 同意流程（GDPR 同意設計待使用者決策）。mock 在 httpClient 邊界，
// viewerApi.submitConsent 用真實作，斷言實際 POST body。

const mockPush = jest.fn();
const mockHttpClient = jest.fn();
const mockLogout = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: jest.fn(),
}));

jest.mock("@/lib/api/httpClient", () => ({
  ...jest.requireActual("@/lib/api/httpClient"),
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
}));

const mockUseAuthSession = useAuthSession as jest.Mock;

function setSession(overrides: Record<string, unknown> = {}) {
  mockUseAuthSession.mockReturnValue({
    user: { viewerId: "v1", displayName: "Viewer" },
    loading: false,
    logout: mockLogout,
    isViewer: true,
    ...overrides,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  setSession();
  mockHttpClient.mockResolvedValue({ success: true });
  mockLogout.mockResolvedValue(undefined);
});

describe("ViewerConsentPage", () => {
  it("loading 時只顯示載入中、不送出同意", () => {
    setSession({ loading: true, user: null });
    render(<ViewerConsentPage />);
    expect(screen.getByText("載入中...")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同意並繼續" })).not.toBeInTheDocument();
    expect(mockHttpClient).not.toHaveBeenCalled();
  });

  it("authUnknown 時顯示重試中、不導回首頁 (ACL)", () => {
    setSession({ user: null, isViewer: false, authUnknown: true });
    render(<ViewerConsentPage />);
    expect(screen.getByText("暫時無法確認登入狀態，重試中…")).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "同意並繼續" })).not.toBeInTheDocument();
  });

  it("未登入導回首頁且不渲染同意鈕", () => {
    setSession({ user: null, isViewer: false });
    render(<ViewerConsentPage />);
    expect(mockPush).toHaveBeenCalled();
    expect(mockPush.mock.calls.every(([arg]) => arg === "/")).toBe(true);
    expect(screen.queryByRole("button", { name: "同意並繼續" })).not.toBeInTheDocument();
    expect(mockHttpClient).not.toHaveBeenCalled();
  });

  it("非 viewer 導回首頁", () => {
    setSession({ isViewer: false });
    render(<ViewerConsentPage />);
    expect(mockPush).toHaveBeenCalled();
    expect(mockPush.mock.calls.every(([arg]) => arg === "/")).toBe(true);
    expect(screen.queryByRole("button", { name: "同意並繼續" })).not.toBeInTheDocument();
  });

  it("只渲染不點擊時不得送出同意（GDPR：同意必須是使用者動作）", () => {
    render(<ViewerConsentPage />);
    expect(screen.getByRole("button", { name: "同意並繼續" })).toBeInTheDocument();
    expect(mockHttpClient).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("同意成功 POST {consented:true, consentVersion:1} 後導向 viewer dashboard", async () => {
    render(<ViewerConsentPage />);
    await userEvent.click(screen.getByRole("button", { name: "同意並繼續" }));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard/viewer"));
    expect(mockHttpClient).toHaveBeenCalledTimes(1);
    const [url, options] = mockHttpClient.mock.calls[0];
    expect(url).toContain("/api/viewer/consent");
    expect(options.method).toBe("POST");
    expect(JSON.parse(options.body)).toEqual({ consented: true, consentVersion: 1 });
  });

  it("同意失敗顯示在地化錯誤、不導向；重試成功清掉錯誤", async () => {
    mockHttpClient.mockRejectedValueOnce(new HttpClientError("boom", 500));
    render(<ViewerConsentPage />);

    await userEvent.click(screen.getByRole("button", { name: "同意並繼續" }));
    expect(await screen.findByText("serverError")).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "同意並繼續" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard/viewer"));
    expect(screen.queryByText("serverError")).not.toBeInTheDocument();
  });

  // ACW：送出途中離開頁面，await 回來不再導向 dashboard
  it("送出途中卸載後不導向", async () => {
    let resolveConsent!: (v: unknown) => void;
    mockHttpClient.mockImplementation(() => new Promise((resolve) => (resolveConsent = resolve)));
    const { unmount } = render(<ViewerConsentPage />);
    await userEvent.click(screen.getByRole("button", { name: "同意並繼續" }));
    unmount();
    await act(async () => {
      resolveConsent({ success: true });
      await Promise.resolve();
    });
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("送出中兩鈕 disabled、連點只送一次，完成後恢復", async () => {
    let resolveConsent!: (v: unknown) => void;
    mockHttpClient.mockImplementation(() => new Promise((resolve) => (resolveConsent = resolve)));
    render(<ViewerConsentPage />);

    const agree = screen.getByRole("button", { name: "同意並繼續" });
    await userEvent.click(agree);
    expect(await screen.findByRole("button", { name: "處理中..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "不同意，登出" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "處理中..." }));
    expect(mockHttpClient).toHaveBeenCalledTimes(1);

    resolveConsent({ success: true });
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard/viewer"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "同意並繼續" })).not.toBeDisabled()
    );
  });

  it("不同意只登出、不送出同意", async () => {
    render(<ViewerConsentPage />);
    await userEvent.click(screen.getByRole("button", { name: "不同意，登出" }));
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
    expect(mockHttpClient).not.toHaveBeenCalled();
  });
});
