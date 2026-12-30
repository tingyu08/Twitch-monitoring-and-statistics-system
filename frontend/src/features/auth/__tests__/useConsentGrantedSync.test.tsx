import { act, render, screen, waitFor } from "@testing-library/react";

import { getMe } from "@/lib/api/auth";
import { HttpClientError } from "@/lib/api/httpClient";
import { CONSENT_GRANTED_EVENT } from "@/lib/consent-event";

import { AuthProvider, useAuthSession } from "../AuthContext";

// 經真 AuthProvider 測，provider 漏接 hook 也會紅
jest.mock("@/lib/api/auth", () => ({
  captureAuthEpoch: jest.fn(() => 0),
  getMe: jest.fn(),
  isAuthEpochCurrent: jest.fn(() => true),
  logout: jest.fn(),
  isStreamer: (user: { role?: string }) => user?.role === "streamer",
  isViewer: (user: { role?: string }) => user?.role === "viewer",
}));
jest.mock("@/hooks/useExtensionSync", () => ({ useExtensionSync: jest.fn() }));

const mockGetMe = getMe as jest.Mock;
const viewer = {
  role: "viewer",
  viewerId: "v1",
  twitchUserId: "t1",
  displayName: "Viewer",
  consentedAt: null,
  consentVersion: null,
};

function Consumer() {
  const { user, loading } = useAuthSession();
  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="consentedAt">{String(user?.consentedAt)}</span>
    </div>
  );
}

async function renderSettled() {
  render(
    <AuthProvider>
      <Consumer />
    </AuthProvider>
  );
  await waitFor(() => expect(screen.getByTestId("loading")).toHaveTextContent("false"));
}

function grantConsent() {
  act(() => {
    window.dispatchEvent(new Event(CONSENT_GRANTED_EVENT));
  });
}

describe("useConsentGrantedSync", () => {
  beforeEach(() => {
    mockGetMe.mockReset();
  });

  it("同意完成後補上 consentedAt，不重抓身分資料", async () => {
    mockGetMe.mockResolvedValue(viewer);
    await renderSettled();
    expect(screen.getByTestId("consentedAt")).toHaveTextContent("null");

    grantConsent();

    const consentedAt = screen.getByTestId("consentedAt").textContent ?? "";
    expect(Number.isNaN(Date.parse(consentedAt))).toBe(false);
    expect(mockGetMe).toHaveBeenCalledTimes(1);
  });

  it("已有同意時間時保留伺服器的值", async () => {
    const consentedAt = "2026-01-01T00:00:00.000Z";
    mockGetMe.mockResolvedValue({ ...viewer, consentedAt });
    await renderSettled();

    grantConsent();

    expect(screen.getByTestId("consentedAt")).toHaveTextContent(consentedAt);
  });

  it("未登入時不產生使用者", async () => {
    mockGetMe.mockRejectedValue(new HttpClientError("Unauthorized", 401));
    await renderSettled();

    grantConsent();

    expect(screen.getByTestId("consentedAt")).toHaveTextContent("undefined");
  });
});
