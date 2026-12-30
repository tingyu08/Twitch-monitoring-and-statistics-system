import { act, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// 頁面改 useQuery/useMutation，render 需
// QueryClientProvider（每次 render 新 client，避免快取跨測試外洩）。
function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}
import userEvent from "@testing-library/user-event";
import ViewerSettingsPage from "../page";
import { fetchWithRefresh, httpClient } from "@/lib/api/httpClient";
import { useRouter } from "next/navigation";
import { useAuthSession } from "@/features/auth/AuthContext";
import { viewerApi } from "@/lib/api/viewer";

const mockOpen = jest.fn();

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({
    priority: _priority,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { priority?: boolean }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img {...props} alt={props.alt || ""} />
  ),
}));

jest.mock("@/lib/api/httpClient");
jest.mock("@/lib/api/viewer");
jest.mock("next/navigation", () => ({
  useRouter: jest.fn(),
}));
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: jest.fn(),
}));

describe("ViewerSettingsPage", () => {
  const mockRouter = {
    push: jest.fn(),
    replace: jest.fn(),
  };
  const mockLogout = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    (useRouter as jest.Mock).mockReturnValue(mockRouter);
    (useAuthSession as jest.Mock).mockReturnValue({
      user: {
        viewerId: "viewer-1",
        twitchUserId: "t1",
        displayName: "TestViewer",
        avatarUrl: "https://example.com/avatar.png",
        role: "viewer",
        consentedAt: "2025-01-01T00:00:00.000Z",
      },
      loading: false,
      logout: mockLogout,
    });
    (viewerApi.updatePrivacySettings as jest.Mock).mockResolvedValue({
      success: true,
      message: "ok",
    });
    // 暫停開關要等 privacy settings 載入成功才可用，預設給成功值。
    (viewerApi.getPrivacySettings as jest.Mock).mockResolvedValue({
      pauseCollection: false,
      consentGivenAt: null,
    });
    (viewerApi.getDataSummary as jest.Mock).mockResolvedValue({
      totalMessages: 100,
      totalAggregations: 10,
      channelCount: 5,
      dateRange: { oldest: "2025-01-01T00:00:00.000Z", newest: null },
    });
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        return Promise.resolve({
          hasConsent: true,
          settings: {
            collectDailyWatchTime: true,
            collectWatchTimeDistribution: false,
            collectMonthlyAggregates: true,
            collectChatMessages: false,
            collectInteractions: true,
            collectInteractionFrequency: true,
            collectBadgeProgress: true,
            collectFootprintData: false,
            collectRankings: true,
            collectRadarAnalysis: true,
          },
        });
      }
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: false });
      }
      if (url === "/api/viewer/pref/status" && options?.method === "PATCH") {
        return Promise.resolve({ success: true });
      }
      if (url === "/api/viewer/privacy/export" && options?.method === "POST") {
        return Promise.resolve({
          jobId: "job-1",
          status: "completed",
          expiresAt: "2026-12-30T06:03:00.000Z",
        });
      }
      if (url === "/api/viewer/privacy/delete-account" && options?.method === "POST") {
        return Promise.resolve({ scheduledAt: "2025-01-08T00:00:00.000Z" });
      }
      if (url === "/api/viewer/privacy/cancel-deletion" && options?.method === "POST") {
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({});
    });
    window.open = mockOpen;
    // 下載改 fetchWithRefresh+blob
    (fetchWithRefresh as jest.Mock).mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["x"]),
    });
    window.URL.createObjectURL = jest.fn(() => "blob:mock");
    window.URL.revokeObjectURL = jest.fn();
  });

  it("redirects anonymous users to home", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: null,
      loading: false,
      logout: mockLogout,
    });

    render(<ViewerSettingsPage />);

    await waitFor(() => {
      expect(mockRouter.replace).toHaveBeenCalledWith("/");
    });
  });

  it("shows loading state while auth is pending", () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: null,
      loading: true,
      logout: mockLogout,
    });
    render(<ViewerSettingsPage />);

    expect(screen.getByText("common.loading")).toBeInTheDocument();
  });

  it("renders profile, summary, and privacy sections", async () => {
    render(<ViewerSettingsPage />);

    await waitFor(() => {
      expect(screen.getByText("settings.profile")).toBeInTheDocument();
    });

    expect(screen.getByText("TestViewer")).toBeInTheDocument();
    expect(screen.getByText("Twitch ID: t1")).toBeInTheDocument();
    expect(screen.getByText("settings.dataSummary.title")).toBeInTheDocument();
    // settings header 是頁面標題列（含 h1），維持在 main 內不換結構；
    // 鎖住唯一 main 含 h1，避免日後誤改成 h1 落在 main 外
    expect(screen.getByRole("main")).toContainElement(
      screen.getByRole("heading", { level: 1, name: "settings.title" })
    );
  });

  // 刪除提示 / 撤銷按鈕 / 確認視窗 / 同意日期不再寫死中文與 zh-TW
  it("renders deletion UI and dates via t() and the active locale (EP)", async () => {
    const user = userEvent.setup();
    const dateSpy = jest.spyOn(Date.prototype, "toLocaleDateString");
    let pendingDeletion = true;
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        return Promise.resolve({ settings: {} });
      }
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve(
          pendingDeletion
            ? { hasPendingDeletion: true, remainingDays: 6 }
            : { hasPendingDeletion: false }
        );
      }
      if (url === "/api/viewer/privacy/cancel-deletion" && options?.method === "POST") {
        pendingDeletion = false;
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("⚠️ settings.pendingDeletion.title");
    expect(screen.getByText("settings.pendingDeletion.message")).toBeInTheDocument();
    // 標題/內文淺色約 2.2/1.9:1、取消鈕白字疊 yellow-600 約 2.9:1
    expect(screen.getByText("⚠️ settings.pendingDeletion.title")).toHaveClass(
      "text-yellow-800",
      "dark:text-yellow-200"
    );
    expect(screen.getByText("settings.pendingDeletion.message")).toHaveClass(
      "text-yellow-800",
      "dark:text-yellow-200/80"
    );
    expect(
      screen.getByRole("button", { name: "settings.pendingDeletion.cancelButton" })
    ).toHaveClass("bg-yellow-700", "hover:bg-yellow-800");
    expect(screen.getByText("settings.consentedAt")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "settings.pendingDeletion.cancelButton" }));
    await user.click(
      await screen.findByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })
    );
    expect(screen.getByText("settings.deleteModal.warning")).toBeInTheDocument();
    expect(screen.getByText("settings.deleteModal.point1")).toBeInTheDocument();
    expect(screen.getByText("settings.deleteModal.point2")).toBeInTheDocument();
    expect(screen.getByText("settings.deleteModal.point3")).toBeInTheDocument();

    expect(document.body.textContent).not.toMatch(/[一-鿿]/);
    expect(dateSpy).toHaveBeenCalled();
    for (const [locale] of dateSpy.mock.calls) expect(locale).toBe("en");
    dateSpy.mockRestore();
  });

  it("renders non-viewer fallback, placeholder summary values, and disabled delete state", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: {
        displayName: "Streamer User",
        twitchUserId: "streamer-1",
        role: "streamer",
      },
      loading: false,
      logout: mockLogout,
    });
    (viewerApi.getDataSummary as jest.Mock).mockResolvedValue(null);
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: true, remainingDays: 3 });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);

    await screen.findByText("⚠️ settings.pendingDeletion.title");
    expect(screen.queryByAltText("Streamer User")).not.toBeInTheDocument();
    expect(screen.getByText("Twitch ID:")).toBeInTheDocument();
    expect(screen.getAllByText("-").length).toBeGreaterThan(0);
    // pending 時刪除鈕 aria-disabled（保焦點），非原生 disabled
    const deleteButton = screen.getByRole("button", {
      name: "🗑️ settings.dataManagement.deleteButton",
    });
    expect(deleteButton).toHaveAttribute("aria-disabled", "true");
    expect(deleteButton).not.toBeDisabled();
  });

  it("covers export button states and success cancellation flow", async () => {
    const user = userEvent.setup();
    let resolveExport: ((value: unknown) => void) | undefined;
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status")
        return Promise.resolve({ hasPendingDeletion: true, remainingDays: 1 });
      if (url === "/api/viewer/privacy/export" && options?.method === "POST") {
        return new Promise((resolve) => {
          resolveExport = resolve;
        });
      }
      if (url === "/api/viewer/privacy/cancel-deletion" && options?.method === "POST") {
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.pendingDeletion.cancelButton");

    await user.click(
      screen.getByRole("button", { name: "📤 settings.dataManagement.exportButton" })
    );
    // busy 用 aria-disabled 保留焦點，非原生 disabled
    expect(
      screen.getByRole("button", { name: "settings.dataManagement.exporting" })
    ).toHaveAttribute("aria-disabled", "true");
    resolveExport?.({ jobId: "job-2", status: "completed" });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "📥 settings.dataManagement.download" })
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "settings.pendingDeletion.cancelButton" }));
    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.deletionCancelled")).toBeInTheDocument();
    });
  });

  it("covers settings fallback and download-without-job branch", async () => {
    const user = userEvent.setup();
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        return Promise.resolve({ settings: undefined });
      }
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: false });
      }
      if (url === "/api/viewer/privacy/export" && options?.method === "POST") {
        return Promise.resolve({ status: "completed" });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.dataManagement.title");

    await user.click(
      screen.getByRole("button", { name: "📤 settings.dataManagement.exportButton" })
    );
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "📥 settings.dataManagement.download" })
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "📥 settings.dataManagement.download" }));
    expect(fetchWithRefresh).not.toHaveBeenCalled();
  });

  it("navigates back to the dashboard", async () => {
    const user = userEvent.setup();
    render(<ViewerSettingsPage />);
    await screen.findByText("settings.title");

    await user.click(screen.getByRole("button", { name: /settings.backToDashboard/i }));
    expect(mockRouter.push).toHaveBeenCalledWith("/dashboard/viewer");
  });

  it("saves setting toggles and rolls back on failure", async () => {
    const user = userEvent.setup();
    render(<ViewerSettingsPage />);
    await screen.findByText("settings.privacy.title");

    const toggles = screen.getAllByRole("switch");
    // toggles[0] 是新增的 pauseCollection 開關，走
    // viewerApi.updatePrivacySettings；其餘依序是各 collect* 開關。
    // pause 要等 privacy settings 載入成功才啟用。
    await waitFor(() => expect(toggles[0]).toBeEnabled());
    await user.click(toggles[0]!);

    await waitFor(() => {
      expect(viewerApi.updatePrivacySettings).toHaveBeenCalledWith(true);
    });
    expect(screen.getByText("settings.dataManagement.settingsSaved")).toBeInTheDocument();

    // 同意開關要等 pref/status 載入成功才啟用。
    await waitFor(() => expect(toggles[1]).toBeEnabled());
    await user.click(toggles[1]!);

    await waitFor(() => {
      expect(httpClient).toHaveBeenCalledWith("/api/viewer/pref/status", {
        method: "PATCH",
        body: JSON.stringify({ collectDailyWatchTime: false }),
      });
    });

    (httpClient as jest.Mock).mockRejectedValueOnce(new Error("nope"));
    // 用下一個開關觸發儲存失敗回滾
    // collectChatMessages（toggles[4]）驗證失敗回滾。
    await user.click(toggles[4]!);
    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.settingsSaveFailed")).toBeInTheDocument();
    });
  });

  it("all ten privacy switches are effective", async () => {
    render(<ViewerSettingsPage />);
    await screen.findByText("settings.privacy.title");

    const toggles = screen.getAllByRole("switch");
    expect(toggles).toHaveLength(11);
    await waitFor(() => {
      expect(toggles.filter((button) => (button as HTMLButtonElement).disabled)).toHaveLength(0);
    });
    expect(screen.getAllByText("settings.privacy.collectEffect")).toHaveLength(2);
    expect(screen.getAllByText("settings.privacy.displayEffect")).toHaveLength(8);
  });

  it("exports data and downloads completed exports", async () => {
    const user = userEvent.setup();
    render(<ViewerSettingsPage />);
    await screen.findByText("settings.dataManagement.title");

    await user.click(
      screen.getByRole("button", { name: "📤 settings.dataManagement.exportButton" })
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "📥 settings.dataManagement.download" })
      ).toBeInTheDocument();
    });
    // POST 直接回 completed 是沿用既有匯出檔，不得顯示匯出完成
    expect(screen.queryByText("settings.dataManagement.exportCompleted")).not.toBeInTheDocument();
    expect(screen.getByText("settings.dataManagement.exportReusedNote")).toBeInTheDocument();
    // status/alert region 常駐，成功只進 status、alert 為空
    const statusRegion = screen.getByRole("status");
    expect(statusRegion).toHaveTextContent("settings.dataManagement.exportReused");
    expect(screen.getByRole("alert")).toBeEmptyDOMElement();

    await user.click(screen.getByRole("button", { name: "📥 settings.dataManagement.download" }));
    expect(fetchWithRefresh).toHaveBeenCalledWith("/api/viewer/privacy/export/job-1/download", {
      credentials: "include",
      signal: expect.any(AbortSignal),
    });
    // 下載完成訊息進同一個常駐 status region（節點不換，
    // 橫幅子節點換新觸發播報）
    await waitFor(() => {
      expect(
        screen.getByText("settings.dataManagement.exportDownloadCompleted")
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("status")).toBe(statusRegion);
    expect(screen.getByRole("alert")).toBeEmptyDOMElement();
  });

  it("routes download failure into the persistent alert region (ACU)", async () => {
    const user = userEvent.setup();
    (fetchWithRefresh as jest.Mock).mockResolvedValue({ ok: false, status: 500 });
    render(<ViewerSettingsPage />);
    await screen.findByText("settings.dataManagement.title");
    await user.click(
      screen.getByRole("button", { name: "📤 settings.dataManagement.exportButton" })
    );
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "📥 settings.dataManagement.download" })
      ).toBeInTheDocument();
    });
    const statusRegion = screen.getByRole("status");
    const alertRegion = screen.getByRole("alert");
    expect(alertRegion).toBeEmptyDOMElement();

    await user.click(screen.getByRole("button", { name: "📥 settings.dataManagement.download" }));
    // 失敗進先前就存在的 alert region（不是插入新節點），
    // status 清空但節點常駐不卸載
    await waitFor(() => {
      expect(alertRegion).toHaveTextContent("settings.dataManagement.exportDownloadFailed");
    });
    expect(screen.getByRole("alert")).toBe(alertRegion);
    expect(screen.getByRole("status")).toBe(statusRegion);
    expect(statusRegion).toBeEmptyDOMElement();
  });

  it("shows export errors", async () => {
    const user = userEvent.setup();
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status")
        return Promise.resolve({ hasPendingDeletion: false });
      if (url === "/api/viewer/privacy/export" && options?.method === "POST") {
        return Promise.reject(new Error("export failed"));
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.dataManagement.title");
    await user.click(
      screen.getByRole("button", { name: "📤 settings.dataManagement.exportButton" })
    );

    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.exportFailed")).toBeInTheDocument();
    });
  });

  it("handles pending deletion, cancel deletion, and delete confirmation", async () => {
    const user = userEvent.setup();
    // 操作後重抓 deletion-status，mock 需反映狀態變化
    let pendingDeletion = true;
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve(
          pendingDeletion
            ? { hasPendingDeletion: true, remainingDays: 6 }
            : { hasPendingDeletion: false }
        );
      }
      if (url === "/api/viewer/privacy/cancel-deletion" && options?.method === "POST") {
        pendingDeletion = false;
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("⚠️ settings.pendingDeletion.title");
    await user.click(screen.getByRole("button", { name: "settings.pendingDeletion.cancelButton" }));
    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.deletionCancelled")).toBeInTheDocument();
    });

    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve(
          pendingDeletion
            ? {
                hasPendingDeletion: true,
                remainingDays: 7,
                scheduledAt: "2025-01-08T00:00:00.000Z",
              }
            : { hasPendingDeletion: false }
        );
      }
      if (url === "/api/viewer/privacy/delete-account" && options?.method === "POST") {
        pendingDeletion = true;
        return Promise.resolve({ scheduledAt: "2025-01-08T00:00:00.000Z" });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findAllByText("settings.dataManagement.delete");
    await user.click(
      screen.getAllByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })[0]!
    );
    expect(screen.getByText("⚠️ settings.deleteModal.title")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "settings.deleteModal.confirmButton" }));
    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.deleteRequested")).toBeInTheDocument();
    });
  });

  it("shows delete account failures and logout action", async () => {
    const user = userEvent.setup();
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status")
        return Promise.resolve({ hasPendingDeletion: false });
      if (url === "/api/viewer/privacy/delete-account" && options?.method === "POST") {
        return Promise.reject(new Error("delete failed"));
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.dataManagement.title");
    await user.click(screen.getByRole("button", { name: "common.logout" }));
    expect(mockLogout).toHaveBeenCalled();

    await user.click(
      screen.getByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })
    );
    await user.click(screen.getByRole("button", { name: "settings.deleteModal.confirmButton" }));

    // 失敗時對話框不關，訊息必須在 alertdialog 內（頁面橫幅
    // 在 aria-modal 外看不到也播不到），且全頁只有一份不雙播
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() => {
      expect(
        within(dialog).getByText("settings.dataManagement.deleteRequestFailed")
      ).toBeInTheDocument();
    });
    expect(screen.getAllByText("settings.dataManagement.deleteRequestFailed")).toHaveLength(1);
    const firstFailure = within(dialog).getByText("settings.dataManagement.deleteRequestFailed");

    // 連續失敗同文案：橫幅節點換新（mutation 重播），仍只有一份
    await user.click(
      within(dialog).getByRole("button", { name: "settings.deleteModal.confirmButton" })
    );
    await waitFor(() => {
      expect(within(dialog).getByText("settings.dataManagement.deleteRequestFailed")).not.toBe(
        firstFailure
      );
    });
    expect(screen.getAllByText("settings.dataManagement.deleteRequestFailed")).toHaveLength(1);

    // 關閉對話框後同一則改走頁面 alert region
    await user.click(within(dialog).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "settings.dataManagement.deleteRequestFailed"
    );
    expect(screen.getAllByText("settings.dataManagement.deleteRequestFailed")).toHaveLength(1);
  });

  it("shows delete failure on the page when the dialog was closed mid-flight (ACU)", async () => {
    const user = userEvent.setup();
    let rejectDelete: ((error: Error) => void) | undefined;
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status")
        return Promise.resolve({ hasPendingDeletion: false });
      if (url === "/api/viewer/privacy/delete-account" && options?.method === "POST") {
        return new Promise((_resolve, reject) => {
          rejectDelete = reject;
        });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.dataManagement.title");
    await user.click(
      screen.getByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })
    );
    const dialog = await screen.findByRole("alertdialog");
    await user.click(
      within(dialog).getByRole("button", { name: "settings.deleteModal.confirmButton" })
    );
    // 送出中關閉對話框，失敗晚回時訊息走頁面橫幅而非消失
    await user.click(within(dialog).getByRole("button", { name: "common.close" }));
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    await act(async () => {
      rejectDelete?.(new Error("delete failed"));
    });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "settings.dataManagement.deleteRequestFailed"
      );
    });
    expect(screen.getAllByText("settings.dataManagement.deleteRequestFailed")).toHaveLength(1);
  });

  // 撤銷成功 DOM 順序（非螢幕閱讀器播報證明）——成功訊息先進常駐
  // status region、橫幅仍在、焦點仍在撤銷鈕；refresh 完成後橫幅卸載
  // 移焦 h1，region 與訊息節點不變。真機螢幕閱讀器是否打斷播報未驗證。
  it("keeps success message in status region before banner unmount moves focus (ADG DOM order)", async () => {
    const user = userEvent.setup();
    let resolveRefresh: ((value: { hasPendingDeletion: boolean }) => void) | undefined;
    let statusCalls = 0;
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status") {
        statusCalls += 1;
        if (statusCalls === 1)
          return Promise.resolve({ hasPendingDeletion: true, remainingDays: 3 });
        return new Promise((resolve) => {
          resolveRefresh = resolve;
        });
      }
      if (url === "/api/viewer/privacy/cancel-deletion" && options?.method === "POST")
        return Promise.resolve({ success: true });
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    const cancelButton = await screen.findByRole("button", {
      name: "settings.pendingDeletion.cancelButton",
    });
    const statusRegion = screen.getByRole("status");
    await user.click(cancelButton);

    // refresh 未完成：訊息已進 region、橫幅仍在、焦點未移
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent("settings.dataManagement.deletionCancelled");
    });
    const messageNode = screen.getByText("settings.dataManagement.deletionCancelled");
    expect(screen.getByText("⚠️ settings.pendingDeletion.title")).toBeInTheDocument();
    expect(cancelButton).toHaveFocus();

    await act(async () => {
      resolveRefresh?.({ hasPendingDeletion: false });
    });

    await waitFor(() => {
      expect(screen.queryByText("⚠️ settings.pendingDeletion.title")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("heading", { level: 1 })).toHaveFocus();
    expect(screen.getByRole("status")).toBe(statusRegion);
    expect(screen.getByText("settings.dataManagement.deletionCancelled")).toBe(messageNode);
  });

  it("re-announces the same saved text on consecutive toggles (ACU)", async () => {
    const user = userEvent.setup();
    render(<ViewerSettingsPage />);
    await screen.findByText("settings.privacy.title");

    // 無訊息時兩 region 已常駐為空（首則訊息不是插入新節點）
    const statusRegion = screen.getByRole("status");
    expect(statusRegion).toBeEmptyDOMElement();
    expect(screen.getByRole("alert")).toBeEmptyDOMElement();

    const toggles = screen.getAllByRole("switch");
    await waitFor(() => expect(toggles[0]).toBeEnabled());
    await user.click(toggles[0]!); // pause toggle
    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.settingsSaved")).toBeInTheDocument();
    });
    const firstBanner = screen.getByText("settings.dataManagement.settingsSaved");

    // 清除窗（3 秒）內再切 consent，同文案 settingsSaved：
    // region 不換、橫幅節點必須換新，否則無 mutation 不重播
    await waitFor(() => expect(toggles[1]).toBeEnabled());
    await user.click(toggles[1]!);
    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.settingsSaved")).not.toBe(firstBanner);
    });
    expect(screen.getByRole("status")).toBe(statusRegion);
    expect(screen.getAllByText("settings.dataManagement.settingsSaved")).toHaveLength(1);
  });

  // 以前這裡把「deletion-status 讀取失敗仍可按刪除」寫成預期
  // 行為；現在讀取失敗要顯示錯誤並停用刪除，直到載入成功。
  it("shows a load error and disables deletion when deletion-status fails", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (viewerApi.getDataSummary as jest.Mock).mockRejectedValue(new Error("async summary error"));
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        return Promise.reject(new Error("pref fail"));
      }
      if (url === "/api/viewer/privacy/deletion-status" && !options?.method) {
        return Promise.reject(new Error("deletion fail"));
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);

    expect(
      await screen.findByText("settings.dataManagement.deletionStatusLoadError")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })
    ).toBeDisabled();
    // privacy settings 正常載入時暫停開關不受影響
    expect(screen.getByRole("switch", { name: "settings.privacy.pauseCollection" })).toBeEnabled();
    expect(screen.queryByText("settings.privacy.pauseLoadError")).not.toBeInTheDocument();
    errorSpy.mockRestore();
  });

  it("shows a load error and disables the pause switch when privacy settings fail", async () => {
    const user = userEvent.setup();
    // viewerApi.getPrivacySettings 失敗時回 null（內部已 catch）
    (viewerApi.getPrivacySettings as jest.Mock).mockResolvedValue(null);

    render(<ViewerSettingsPage />);

    expect(await screen.findByText("settings.privacy.pauseLoadError")).toBeInTheDocument();
    const pauseSwitch = screen.getByRole("switch", { name: "settings.privacy.pauseCollection" });
    expect(pauseSwitch).toBeDisabled();
    await user.click(pauseSwitch);
    expect(viewerApi.updatePrivacySettings).not.toHaveBeenCalled();
    // 刪除狀態正常載入時刪除鈕仍可用
    expect(
      screen.getByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })
    ).toBeEnabled();
  });

  it("keeps deletion and pause disabled while the status is still loading", async () => {
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/privacy/deletion-status" && !options?.method) {
        return new Promise(() => undefined);
      }
      return Promise.resolve({ settings: {} });
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.dataManagement.title");

    expect(
      screen.getByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })
    ).toBeDisabled();
    expect(screen.getByRole("switch", { name: "settings.privacy.pauseCollection" })).toBeDisabled();
    expect(
      screen.queryByText("settings.dataManagement.deletionStatusLoadError")
    ).not.toBeInTheDocument();
  });

  // pref/status 失敗時 settings 是 {}，以前開關全顯示「關閉」、
  // 可點且出現 Impact 警告（實際預設全開）。現在要停用、不顯示 Impact 並提示錯誤。
  it("shows a load error and disables consent switches when pref/status fails", async () => {
    const user = userEvent.setup();
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        return Promise.reject(new Error("pref fail"));
      }
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: false });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);

    const alert = await screen.findByText("settings.privacy.consentLoadError");
    expect(alert).toHaveAttribute("role", "alert");
    const chatSwitch = screen.getByRole("switch", { name: "settings.privacy.collectChatMessages" });
    const dailySwitch = screen.getByRole("switch", {
      name: "settings.privacy.collectDailyWatchTime",
    });
    expect(chatSwitch).toBeDisabled();
    expect(dailySwitch).toBeDisabled();
    expect(screen.queryByText(/settings\.privacy\.\w+Impact/)).not.toBeInTheDocument();
    await user.click(chatSwitch);
    expect(httpClient).not.toHaveBeenCalledWith(
      "/api/viewer/pref/status",
      expect.objectContaining({ method: "PATCH" })
    );
    // 其他區塊不受影響
    expect(screen.getByRole("switch", { name: "settings.privacy.pauseCollection" })).toBeEnabled();
  });

  it("treats a pref/status payload without settings as a load failure", async () => {
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        return Promise.resolve({ error: "boom" });
      }
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: false });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);

    expect(await screen.findByText("settings.privacy.consentLoadError")).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "settings.privacy.collectChatMessages" })
    ).toBeDisabled();
  });

  it("keeps consent switches disabled without impact warnings while pref/status loads", async () => {
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        return new Promise(() => undefined);
      }
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: false });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.privacy.title");

    expect(
      screen.getByRole("switch", { name: "settings.privacy.collectChatMessages" })
    ).toBeDisabled();
    expect(
      screen.getByRole("switch", { name: "settings.privacy.collectDailyWatchTime" })
    ).toBeDisabled();
    expect(screen.queryByText(/settings\.privacy\.\w+Impact/)).not.toBeInTheDocument();
    expect(screen.queryByText("settings.privacy.consentLoadError")).not.toBeInTheDocument();
  });

  it("shows impact warnings only for disabled consents once pref/status loads", async () => {
    render(<ViewerSettingsPage />);

    const chatSwitch = await screen.findByRole("switch", {
      name: "settings.privacy.collectChatMessages",
    });
    await waitFor(() => expect(chatSwitch).toBeEnabled());
    // 預設 mock：collectChatMessages=false → 顯示 Impact；collectDailyWatchTime=true → 不顯示
    expect(screen.getByText(/settings\.privacy\.collectChatMessagesImpact/)).toBeInTheDocument();
    expect(
      screen.queryByText(/settings\.privacy\.collectDailyWatchTimeImpact/)
    ).not.toBeInTheDocument();
    expect(screen.queryByText("settings.privacy.consentLoadError")).not.toBeInTheDocument();
  });

  it("allows dismissing the delete confirmation modal", async () => {
    const user = userEvent.setup();
    render(<ViewerSettingsPage />);
    const deleteButton = await screen.findByRole("button", {
      name: "🗑️ settings.dataManagement.deleteButton",
    });
    await waitFor(() => expect(deleteButton).toBeEnabled());

    await user.click(deleteButton);
    expect(screen.getByText("⚠️ settings.deleteModal.title")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "common.cancel" }));
    expect(screen.queryByText("⚠️ settings.deleteModal.title")).not.toBeInTheDocument();
  });

  it("logs when privacy data loading throws before Promise.all resolves", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        throw new Error("sync privacy failure");
      }
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: false });
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);

    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith("Failed to load privacy data:", expect.any(Error));
    });
    // 整批載入失敗時兩項都顯示錯誤並停用
    expect(
      await screen.findByText("settings.dataManagement.deletionStatusLoadError")
    ).toBeInTheDocument();
    expect(screen.getByText("settings.privacy.pauseLoadError")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })
    ).toBeDisabled();
    expect(screen.getByRole("switch", { name: "settings.privacy.pauseCollection" })).toBeDisabled();
    // 同意開關也視為未載入
    expect(screen.getByText("settings.privacy.consentLoadError")).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "settings.privacy.collectChatMessages" })
    ).toBeDisabled();

    errorSpy.mockRestore();
  });

  // 沒有重試的話，開關與刪除鈕會一直停用到使用者自己重新整理
  it("任一區塊按重試就補抓所有載入失敗的項目並恢復操作", async () => {
    const user = userEvent.setup();
    const summary = {
      totalMessages: 100,
      channelCount: 5,
      dateRange: { oldest: null, newest: null },
    };
    let down = true;
    (viewerApi.getPrivacySettings as jest.Mock).mockImplementation(async () =>
      down ? null : { pauseCollection: true }
    );
    (viewerApi.getDataSummary as jest.Mock).mockImplementation(async () => (down ? null : summary));
    (httpClient as jest.Mock).mockImplementation(async (url: string) => {
      if (down) throw new Error("down");
      return url === "/api/viewer/pref/status"
        ? { hasConsent: true, settings: { collectChatMessages: true } }
        : { hasPendingDeletion: false };
    });
    render(<ViewerSettingsPage />);
    const pauseSwitch = screen.getByRole("switch", { name: "settings.privacy.pauseCollection" });
    const chatSwitch = screen.getByRole("switch", { name: "settings.privacy.collectChatMessages" });
    const deleteButton = screen.getByRole("button", {
      name: "🗑️ settings.dataManagement.deleteButton",
    });

    // 暫停收集、隱私開關、刪除帳號各一個
    expect(await screen.findAllByRole("button", { name: "retry" })).toHaveLength(3);
    await user.click(screen.getAllByRole("button", { name: "retry" })[0]!);
    expect(await screen.findAllByRole("button", { name: "retry" })).toHaveLength(3);
    expect(pauseSwitch).toBeDisabled();

    down = false;
    await user.click(screen.getAllByRole("button", { name: "retry" })[0]!);
    await waitFor(() => expect(pauseSwitch).toBeEnabled());
    expect(pauseSwitch).toBeChecked();
    await waitFor(() => expect(chatSwitch).toBeEnabled());
    expect(chatSwitch).toBeChecked();
    await waitFor(() => expect(deleteButton).toBeEnabled());
    expect(await screen.findByText("100")).toBeInTheDocument();
    expect(screen.queryByText(/LoadError$/)).not.toBeInTheDocument();
  });

  // 已載入的項目跟著重抓的話，還沒送出的草稿會被重設成全關
  it("重試只補抓失敗的項目，不動已載入的同意草稿", async () => {
    const user = userEvent.setup();
    (viewerApi.getPrivacySettings as jest.Mock).mockResolvedValueOnce(null);
    (httpClient as jest.Mock).mockImplementation(async (url: string) =>
      url === "/api/viewer/pref/status"
        ? { hasConsent: false, settings: { collectChatMessages: true } }
        : { hasPendingDeletion: false }
    );
    render(<ViewerSettingsPage />);
    const pauseSwitch = screen.getByRole("switch", { name: "settings.privacy.pauseCollection" });
    const chatSwitch = screen.getByRole("switch", { name: "settings.privacy.collectChatMessages" });
    await waitFor(() => expect(chatSwitch).toBeEnabled());
    await user.click(chatSwitch);
    expect(chatSwitch).toBeChecked();

    await user.click(screen.getByRole("button", { name: "retry" }));
    await waitFor(() => expect(pauseSwitch).toBeEnabled());

    expect(chatSwitch).toBeChecked();
    const urls = (httpClient as jest.Mock).mock.calls.map(([url]) => url);
    expect(urls.filter((url) => url === "/api/viewer/pref/status")).toHaveLength(1);
    expect(urls.filter((url) => url === "/api/viewer/privacy/deletion-status")).toHaveLength(1);
    expect(viewerApi.getDataSummary).toHaveBeenCalledTimes(1);
  });

  it("shows cancel deletion errors and clears flash messages after timeout", async () => {
    const user = userEvent.setup();
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method)
        return Promise.resolve({ settings: {} });
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: true, remainingDays: 2 });
      }
      if (url === "/api/viewer/privacy/cancel-deletion" && options?.method === "POST") {
        return Promise.reject(new Error("cancel failed"));
      }
      return Promise.resolve({});
    });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.pendingDeletion.cancelButton");
    await user.click(screen.getByRole("button", { name: "settings.pendingDeletion.cancelButton" }));

    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.cancelDeletionFailed")).toBeInTheDocument();
    });
  });

  it("clears success messages after their timeout windows", async () => {
    jest.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });

    render(<ViewerSettingsPage />);
    await screen.findByText("settings.dataManagement.title");

    await user.click(
      screen.getByRole("button", { name: "📤 settings.dataManagement.exportButton" })
    );
    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.exportReused")).toBeInTheDocument();
    });

    jest.advanceTimersByTime(3000);
    await waitFor(() => {
      expect(screen.queryByText("settings.dataManagement.exportReused")).not.toBeInTheDocument();
    });
    // 橫幅清除後，下載鈕旁的舊檔說明仍在
    expect(screen.getByText("settings.dataManagement.exportReusedNote")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "🗑️ settings.dataManagement.deleteButton" })
    );
    await user.click(screen.getByRole("button", { name: "settings.deleteModal.confirmButton" }));
    await waitFor(() => {
      expect(screen.getByText("settings.dataManagement.deleteRequested")).toBeInTheDocument();
    });

    jest.advanceTimersByTime(5000);
    await waitFor(() => {
      expect(screen.queryByText("settings.dataManagement.deleteRequested")).not.toBeInTheDocument();
    });

    jest.useRealTimers();
  });
});

// 匯出輪詢單次失敗不再視為匯出失敗
describe("ViewerSettingsPage export polling resilience", () => {
  const JOB_STATUS_URL = "/api/viewer/privacy/export/job-dq";

  // httpClient 是 automock，HttpClientError 實例不會帶 status，改用帶欄位的 Error
  const httpError = (status: number, retryAfterMs?: number) =>
    Object.assign(new Error(`status ${status}`), { status, retryAfterMs });

  const advance = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });

  const statusCalls = () =>
    (httpClient as jest.Mock).mock.calls.filter(([url]) => url === JOB_STATUS_URL).length;

  const setup = (pollImpl: () => Promise<unknown>) => {
    (useRouter as jest.Mock).mockReturnValue({ push: jest.fn(), replace: jest.fn() });
    (useAuthSession as jest.Mock).mockReturnValue({
      user: { viewerId: "viewer-1", twitchUserId: "t1", displayName: "V", role: "viewer" },
      loading: false,
      logout: jest.fn(),
    });
    (viewerApi.getPrivacySettings as jest.Mock).mockResolvedValue({ pauseCollection: false });
    (viewerApi.getDataSummary as jest.Mock).mockResolvedValue(null);
    (httpClient as jest.Mock).mockImplementation((url: string, options?: RequestInit) => {
      if (url === "/api/viewer/pref/status" && !options?.method) {
        return Promise.resolve({ settings: {} });
      }
      if (url === "/api/viewer/privacy/deletion-status") {
        return Promise.resolve({ hasPendingDeletion: false });
      }
      if (url === "/api/viewer/privacy/export" && options?.method === "POST") {
        return Promise.resolve({ jobId: "job-dq", status: "processing" });
      }
      if (url === JOB_STATUS_URL) return pollImpl();
      return Promise.resolve({});
    });
  };

  const startExport = async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    const view = render(<ViewerSettingsPage />);
    await advance(0);
    await user.click(
      screen.getByRole("button", { name: "📤 settings.dataManagement.exportButton" })
    );
    await advance(0);
    expect(screen.getByText("settings.dataManagement.exportProcessing")).toBeInTheDocument();
    return { user, view };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    window.open = mockOpen;
    (fetchWithRefresh as jest.Mock).mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["x"]),
    });
    window.URL.createObjectURL = jest.fn(() => "blob:mock");
    window.URL.revokeObjectURL = jest.fn();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("skips transient poll errors and keeps the jobId for download", async () => {
    const responses: Array<() => Promise<unknown>> = [
      () => Promise.reject(new Error("Request timed out")),
      () => Promise.reject(httpError(503)),
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => Promise.resolve({ job: { status: "processing" } }),
      () => Promise.resolve({ job: { status: "completed", downloadReady: true } }),
    ];
    setup(() => (responses.shift() ?? (() => Promise.resolve({})))());
    const { user } = await startExport();

    for (let i = 0; i < 5; i++) {
      await advance(2000);
    }

    expect(screen.queryByText("settings.dataManagement.exportFailed")).not.toBeInTheDocument();
    const download = await screen.findByRole("button", {
      name: "📥 settings.dataManagement.download",
    });
    await user.click(download);
    expect(fetchWithRefresh).toHaveBeenCalledWith("/api/viewer/privacy/export/job-dq/download", {
      credentials: "include",
      signal: expect.any(AbortSignal),
    });
  });

  it("shows failure only after consecutive poll failures reach the limit", async () => {
    setup(() => Promise.reject(httpError(500)));
    await startExport();

    for (let i = 0; i < 4; i++) {
      await advance(2000);
    }
    expect(screen.queryByText("settings.dataManagement.exportFailed")).not.toBeInTheDocument();
    // busy 用 aria-disabled 保留焦點，非原生 disabled
    expect(
      screen.getByRole("button", { name: "settings.dataManagement.exporting" })
    ).toHaveAttribute("aria-disabled", "true");

    await advance(2000);
    expect(screen.getByText("settings.dataManagement.exportFailed")).toBeInTheDocument();
    expect(statusCalls()).toBe(5);

    // 迴圈已停止
    await advance(20000);
    expect(statusCalls()).toBe(5);
  });

  it("resets the failure count after a successful poll", async () => {
    const responses: Array<() => Promise<unknown>> = [
      ...Array.from({ length: 4 }, () => () => Promise.reject(httpError(502))),
      () => Promise.resolve({ job: { status: "processing" } }),
      ...Array.from({ length: 4 }, () => () => Promise.reject(httpError(502))),
      () => Promise.resolve({ job: { status: "completed" } }),
    ];
    setup(() => (responses.shift() ?? (() => Promise.resolve({})))());
    await startExport();

    for (let i = 0; i < 10; i++) {
      await advance(2000);
    }
    expect(screen.queryByText("settings.dataManagement.exportFailed")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "📥 settings.dataManagement.download" })
    ).toBeInTheDocument();
  });

  it("delays the next poll by retryAfterMs on 429 without counting it as failure", async () => {
    const responses: Array<() => Promise<unknown>> = [
      () => Promise.reject(httpError(429, 10000)),
      () => Promise.resolve({ job: { status: "completed" } }),
    ];
    setup(() => (responses.shift() ?? (() => Promise.resolve({})))());
    await startExport();

    await advance(2000);
    expect(statusCalls()).toBe(1);

    await advance(9000);
    expect(statusCalls()).toBe(1);

    await advance(1000);
    expect(statusCalls()).toBe(2);
    expect(
      screen.getByRole("button", { name: "📥 settings.dataManagement.download" })
    ).toBeInTheDocument();
  });

  it("still reports job failed status immediately", async () => {
    setup(() => Promise.resolve({ job: { status: "failed" } }));
    await startExport();

    await advance(2000);
    expect(screen.getByText("settings.dataManagement.exportFailed")).toBeInTheDocument();
    expect(statusCalls()).toBe(1);
  });

  it("stops polling after unmount", async () => {
    setup(() => Promise.resolve({ job: { status: "processing" } }));
    const { view } = await startExport();

    await advance(2000);
    expect(statusCalls()).toBe(1);

    view.unmount();
    await advance(20000);
    expect(statusCalls()).toBe(1);
  });
});

// 狀態訊息改走 t()，兩個語系都必須有對應 key（en 不再顯示中文）
describe("settings.dataManagement status message keys", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const STATUS_KEYS = [
    "settingsSaved",
    "settingsSaveFailed",
    "exportCompleted",
    "exportReused",
    "exportReusedNote",
    "exportProcessing",
    "downloading",
    "exportFailed",
    "exportDownloadFailed",
    "exportDownloadCompleted",
    "exportUnavailable",
    "exportSessionExpired",
    "exportStillProcessing",
    "deleteRequested",
    "deleteRequestFailed",
    "deletionCancelled",
    "cancelDeletionFailed",
  ] as const;

  // 刪除提示 / 確認視窗 / 同意日期用到的 key 兩語系都要有，且保留插值參數
  it.each(["zh-TW", "en"])("%s defines deletion and consent keys (EP)", (locale) => {
    const file = path.join(process.cwd(), "messages", `${locale}.json`);
    const { settings } = JSON.parse(fs.readFileSync(file, "utf8")) as {
      settings: {
        consentedAt: string;
        pendingDeletion: Record<string, string>;
        deleteModal: Record<string, string>;
      };
    };
    expect(settings.consentedAt).toContain("{date}");
    expect(settings.pendingDeletion.message).toContain("{days}");
    const texts = [
      settings.consentedAt,
      settings.pendingDeletion.title,
      settings.pendingDeletion.message,
      settings.pendingDeletion.cancelButton,
      ...["title", "warning", "point1", "point2", "point3"].map((k) => settings.deleteModal[k]),
    ];
    for (const text of texts) expect(typeof text).toBe("string");
    if (locale === "en") {
      for (const text of texts) expect(text).not.toMatch(/[一-鿿]/);
    }
  });

  it.each(["zh-TW", "en"])("%s defines every status key", (locale) => {
    const file = path.join(process.cwd(), "messages", `${locale}.json`);
    const messages = JSON.parse(fs.readFileSync(file, "utf8")) as {
      settings: { dataManagement: Record<string, string> };
    };
    for (const key of STATUS_KEYS) {
      expect(typeof messages.settings.dataManagement[key]).toBe("string");
    }
    // 少了時刻，使用者不知道何時再匯出才會拿到新檔
    expect(messages.settings.dataManagement.exportReusedNote).toContain("{time}");
    if (locale === "en") {
      for (const key of STATUS_KEYS) {
        expect(messages.settings.dataManagement[key]).not.toMatch(/[一-鿿]/);
      }
    }
  });
});
