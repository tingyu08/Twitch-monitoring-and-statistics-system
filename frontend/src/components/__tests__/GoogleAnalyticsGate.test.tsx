/**
 * GoogleAnalyticsGate 測試（第 6 輪審查 AEY，rescore-2 #28）
 * 預設（requireConsent=false）行為不變直接載入；開啟時未同意不載入，
 * 收到同意事件才載入。
 */
import { act, render } from "@testing-library/react";

import { GA_CONSENT_EVENT, GoogleAnalyticsGate, shouldLoadGa } from "../GoogleAnalyticsGate";

jest.mock("@next/third-parties/google", () => ({
  GoogleAnalytics: ({ gaId }: { gaId: string }) => <div data-testid="ga">{gaId}</div>,
}));

describe("shouldLoadGa (AEY #28)", () => {
  it("loads by default when consent is not required", () => {
    expect(shouldLoadGa(false, null)).toBe(true);
  });

  it("requires granted consent when the gate is on", () => {
    expect(shouldLoadGa(true, null)).toBe(false);
    expect(shouldLoadGa(true, "denied")).toBe(false);
    expect(shouldLoadGa(true, "granted")).toBe(true);
  });
});

describe("GoogleAnalyticsGate (AEY #28)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("renders GA immediately when requireConsent is false (current behavior)", () => {
    const { getByTestId } = render(<GoogleAnalyticsGate gaId="G-TEST" requireConsent={false} />);
    expect(getByTestId("ga")).toBeInTheDocument();
  });

  it("withholds GA until the consent event when requireConsent is true", () => {
    const { queryByTestId, getByTestId } = render(
      <GoogleAnalyticsGate gaId="G-TEST" requireConsent={true} />
    );
    expect(queryByTestId("ga")).toBeNull();

    act(() => {
      window.dispatchEvent(new Event(GA_CONSENT_EVENT));
    });
    expect(getByTestId("ga")).toBeInTheDocument();
  });

  it("renders GA when consent was granted in a previous visit", () => {
    localStorage.setItem("ga_consent", "granted");
    const { getByTestId } = render(<GoogleAnalyticsGate gaId="G-TEST" requireConsent={true} />);
    expect(getByTestId("ga")).toBeInTheDocument();
  });
});
