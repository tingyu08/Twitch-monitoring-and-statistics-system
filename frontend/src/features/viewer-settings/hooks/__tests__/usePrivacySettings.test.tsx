import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { updateConsentSettings } from "@/lib/api/privacy";
import { viewerApi } from "@/lib/api/viewer";

import type { PrivacyDataSource } from "../usePrivacyData";
import { usePrivacySettings } from "../usePrivacySettings";

jest.mock("@/lib/api/privacy", () => ({
  updateConsentSetting: jest.fn(),
  updateConsentSettings: jest.fn(),
}));
jest.mock("@/lib/api/viewer", () => ({
  viewerApi: { updatePrivacySettings: jest.fn(), submitConsent: jest.fn() },
}));

const SAVED = { type: "success", text: "settings.dataManagement.settingsSaved" };
const FAILED = { type: "error", text: "settings.dataManagement.settingsSaveFailed" };

function makeSource(overrides: Record<string, unknown> = {}): PrivacyDataSource {
  return {
    data: {
      consentData: {
        hasConsent: false,
        settings: { collectChatMessages: true, collectWatchTime: true },
      },
      summary: null,
      deletionData: { hasPendingDeletion: false },
      privacySettings: { pauseCollection: false },
    },
    dataUpdatedAt: 1,
    isError: false,
    errorUpdatedAt: 0,
    ...overrides,
  } as unknown as PrivacyDataSource;
}

function setup(source: PrivacyDataSource) {
  const setMessage = jest.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const rendered = renderHook(() => usePrivacySettings(source, setMessage), { wrapper });
  return { ...rendered, setMessage };
}

describe("usePrivacySettings", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (updateConsentSettings as jest.Mock).mockResolvedValue({ success: true });
    (viewerApi.submitConsent as jest.Mock).mockResolvedValue({ success: true });
    (viewerApi.updatePrivacySettings as jest.Mock).mockResolvedValue({ success: true });
  });

  it("未同意時草稿全關，確認後先送完整草稿再送同意確認", async () => {
    const { result, setMessage, unmount } = setup(makeSource());
    expect(result.current.hasConsent).toBe(false);
    expect(result.current.settings).toEqual({
      collectChatMessages: false,
      collectWatchTime: false,
    });

    await act(async () => {
      await result.current.handleToggle("collectChatMessages");
    });
    expect(updateConsentSettings).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.handleConfirmConsent();
    });
    expect(updateConsentSettings).toHaveBeenCalledWith({
      collectChatMessages: true,
      collectWatchTime: false,
    });
    expect(viewerApi.submitConsent).toHaveBeenCalledWith(true, 2);
    expect(result.current.hasConsent).toBe(true);
    expect(setMessage).toHaveBeenCalledWith(SAVED);
    unmount();
  });

  it("確認同意失敗時維持未同意並顯示錯誤", async () => {
    (updateConsentSettings as jest.Mock).mockRejectedValue(new Error("boom"));
    const { result, setMessage } = setup(makeSource());

    await act(async () => {
      await result.current.handleConfirmConsent();
    });
    expect(viewerApi.submitConsent).not.toHaveBeenCalled();
    expect(result.current.hasConsent).toBe(false);
    expect(setMessage).toHaveBeenCalledWith(FAILED);
  });

  it("整批載入失敗時 consent 與 pause 都標記載入錯誤", () => {
    const { result } = setup(makeSource({ data: undefined, isError: true, errorUpdatedAt: 2 }));
    expect(result.current.consentLoadError).toBe(true);
    expect(result.current.pauseLoadError).toBe(true);
  });

  it("暫停收集 API 回失敗時回滾開關並顯示錯誤", async () => {
    (viewerApi.updatePrivacySettings as jest.Mock).mockResolvedValue(null);
    const { result, setMessage } = setup(makeSource());
    expect(result.current.pauseLoaded).toBe(true);

    await act(async () => {
      await result.current.handlePauseToggle();
    });
    expect(result.current.pauseCollection).toBe(false);
    expect(setMessage).toHaveBeenCalledWith(FAILED);
  });
});
