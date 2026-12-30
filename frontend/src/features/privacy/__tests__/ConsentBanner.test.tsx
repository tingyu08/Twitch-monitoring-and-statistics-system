import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import {
  buildConsentBannerHandlers,
  ConsentBanner,
  ConsentBannerWrapper,
  isHttpClient401Instance,
  isUnauthorizedConsentError,
} from "../components/ConsentBanner";
import { httpClient, HttpClientError } from "@/lib/api/httpClient";
import { useRouter } from "next/navigation";

// Mock httpClient
jest.mock("@/lib/api/httpClient");

// 帶出 minutes 供限流文案斷言等待時間，其餘只回鍵名
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: { minutes?: number }) =>
    values?.minutes === undefined ? key : `${key}:${values.minutes}`,
  useLocale: () => "en",
}));

// Mock useRouter
jest.mock("next/navigation", () => ({
  useRouter: jest.fn(),
  usePathname: jest.fn(() => "/zh-TW/dashboard"),
}));

describe("ConsentBanner", () => {
  const mockPush = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    (useRouter as jest.Mock).mockReturnValue({ push: mockPush });
  });

  it("should not render if user has already consented", async () => {
    (httpClient as jest.Mock).mockResolvedValueOnce({ hasConsent: true });

    const { container } = render(<ConsentBannerWrapper />);

    await waitFor(() => {
      expect(container.firstChild).toBeNull();
    });
  });

  it("should render if user has NOT consented", async () => {
    (httpClient as jest.Mock).mockResolvedValueOnce({ hasConsent: false });

    render(<ConsentBannerWrapper />);

    await waitFor(() => {
      expect(screen.getByText("title")).toBeInTheDocument();
    });
  });

  it("should handle accept all", async () => {
    (httpClient as jest.Mock)
      .mockResolvedValueOnce({ hasConsent: false }) // Check status
      .mockResolvedValueOnce({}); // Accept all call

    render(<ConsentBannerWrapper />);

    await waitFor(() => {
      expect(screen.getByText("acceptAll")).toBeInTheDocument();
    });

    const acceptBtn = screen.getByText("acceptAll");
    fireEvent.click(acceptBtn);

    await waitFor(() => {
      expect(httpClient).toHaveBeenCalledWith("/api/viewer/pref/opt-all", {
        method: "POST",
      });
    });
  });

  it("should navigate to settings when configuring", async () => {
    (httpClient as jest.Mock).mockResolvedValueOnce({ hasConsent: false });

    render(<ConsentBannerWrapper />);

    await waitFor(() => {
      expect(screen.getByText("customize")).toBeInTheDocument();
    });

    const customizeBtn = screen.getByText("customize");
    fireEvent.click(customizeBtn);

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith("/dashboard/viewer/settings?mode=privacy");
    });
  });

  // API 優先於 localStorage——換帳號/自訂設定後未同意者
  // 仍要看到橫幅；已同意（hasConsent）才不顯示。
  it("asks API first: shown flag alone does not suppress banner when not consented", async () => {
    localStorage.setItem("consent_banner_shown", "true");
    (httpClient as jest.Mock).mockResolvedValueOnce({ hasConsent: false });

    render(<ConsentBannerWrapper />);

    await waitFor(() => {
      expect(screen.getByText("acceptAll")).toBeInTheDocument();
    });
    expect(httpClient).toHaveBeenCalled();
  });

  it("does not render banner when API reports consent", async () => {
    localStorage.setItem("consent_banner_shown", "true");
    (httpClient as jest.Mock).mockResolvedValueOnce({ hasConsent: true });

    const { container } = render(<ConsentBannerWrapper />);

    await waitFor(() => {
      expect(container.firstChild).toBeNull();
    });
  });

  it("should silently skip banner when API returns 401 HttpClientError", async () => {
    const error401 = Object.assign(Object.create(HttpClientError.prototype), { status: 401 });
    (httpClient as jest.Mock).mockRejectedValueOnce(error401);

    const { container } = render(<ConsentBannerWrapper />);

    await waitFor(() => {
      // No banner shown - 401 means unauthenticated
      expect(container.firstChild).toBeNull();
    });
  });

  it("should handle non-401 errors from API gracefully (no crash)", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (httpClient as jest.Mock).mockRejectedValueOnce(new Error("Server error"));

    const { container } = render(<ConsentBannerWrapper />);

    await waitFor(() => {
      // Error is logged but banner is not shown
      expect(container.firstChild).toBeNull();
    });

    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("should handle accept all error gracefully", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (httpClient as jest.Mock)
      .mockResolvedValueOnce({ hasConsent: false }) // Check status
      .mockRejectedValueOnce(new Error("Accept failed")) // Accept all fails
      .mockResolvedValueOnce({}); // Retry succeeds

    render(<ConsentBannerWrapper />);

    await waitFor(() => {
      expect(screen.getByText("acceptAll")).toBeInTheDocument();
    });

    const acceptBtn = screen.getByText("acceptAll");
    fireEvent.click(acceptBtn);

    // 失敗可見提示（role=alert）+ 可重試，不寫 localStorage
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("acceptFailed");
    });
    expect(consoleErrorSpy).toHaveBeenCalledWith("接受同意失敗:", expect.any(Error));
    expect(localStorage.getItem("consent_banner_shown")).toBeNull();

    fireEvent.click(screen.getByText("retryAccept"));
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
    expect(localStorage.getItem("consent_banner_shown")).toBe("true");

    consoleErrorSpy.mockRestore();
  });

  // 伺服器有回應就不是連線問題，不可叫使用者檢查連線
  it.each([
    [
      "限流說明等多久",
      { status: 429, code: "RATE_LIMITED", retryAfterMs: 90_000 },
      "acceptRateLimited:2",
    ],
    ["限流但讀不到等待時間", { status: 429, code: "RATE_LIMITED" }, "rateLimited"],
    ["伺服器錯誤", { status: 500, code: "INTERNAL_ERROR" }, "serverError"],
  ])("接受失敗：%s", async (_name, failure, expected) => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (httpClient as jest.Mock)
      .mockResolvedValueOnce({ hasConsent: false })
      .mockRejectedValueOnce(Object.assign(new Error("x"), failure));
    render(<ConsentBannerWrapper />);

    fireEvent.click(await screen.findByText("acceptAll"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(expected);
    expect(screen.getByText("retryAccept")).toBeEnabled();
    expect(localStorage.getItem("consent_banner_shown")).toBeNull();
    consoleErrorSpy.mockRestore();
  });

  it("登入失效時說明原因並停用重試", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    (httpClient as jest.Mock)
      .mockResolvedValueOnce({ hasConsent: false })
      .mockRejectedValueOnce(
        Object.assign(Object.create(HttpClientError.prototype), { status: 401 })
      );
    render(<ConsentBannerWrapper />);

    fireEvent.click(await screen.findByText("acceptAll"));

    expect(await screen.findByRole("alert")).toHaveTextContent("unauthorized");
    expect(screen.getByText("retryAccept")).toBeDisabled();
    consoleErrorSpy.mockRestore();
  });

  it("ConsentBanner standalone should render with onAcceptAll and onCustomize props", () => {
    const onAcceptAll = jest.fn();
    const onCustomize = jest.fn();

    render(<ConsentBanner onAcceptAll={onAcceptAll} onCustomize={onCustomize} />);

    expect(screen.getByText("title")).toBeInTheDocument();
    expect(screen.getByText("acceptAll")).toBeInTheDocument();
    expect(screen.getByText("customize")).toBeInTheDocument();
  });

  it("ConsentBanner onAcceptAll is called when button is clicked", () => {
    const onAcceptAll = jest.fn();
    const onCustomize = jest.fn();

    render(<ConsentBanner onAcceptAll={onAcceptAll} onCustomize={onCustomize} />);

    fireEvent.click(screen.getByText("acceptAll"));
    expect(onAcceptAll).toHaveBeenCalledTimes(1);
  });

  it("ConsentBanner onCustomize is called when button is clicked", () => {
    const onAcceptAll = jest.fn();
    const onCustomize = jest.fn();

    render(<ConsentBanner onAcceptAll={onAcceptAll} onCustomize={onCustomize} />);

    fireEvent.click(screen.getByText("customize"));
    expect(onCustomize).toHaveBeenCalledTimes(1);
  });

  it("isUnauthorizedConsentError only matches 401 HttpClientError", () => {
    const mockedHttp401 = Object.assign(Object.create(HttpClientError.prototype), { status: 401 });
    expect(isHttpClient401Instance(mockedHttp401)).toBe(true);
    expect(isHttpClient401Instance(new Error("oops"))).toBe(false);
    expect(isUnauthorizedConsentError(mockedHttp401)).toBe(true);
    expect(isUnauthorizedConsentError({ status: 403 })).toBe(false);
    expect(isUnauthorizedConsentError({ status: 401 })).toBe(false);
    expect(isUnauthorizedConsentError(new Error("oops"))).toBe(false);
  });

  it("buildConsentBannerHandlers customizes and routes correctly", () => {
    const push = jest.fn();
    const setShowBanner = jest.fn();

    buildConsentBannerHandlers({ router: { push }, setShowBanner }).handleCustomize();

    expect(localStorage.getItem("consent_banner_shown")).toBe("true");
    expect(setShowBanner).toHaveBeenCalledWith(false);
    expect(push).toHaveBeenCalledWith("/dashboard/viewer/settings?mode=privacy");
  });
});
