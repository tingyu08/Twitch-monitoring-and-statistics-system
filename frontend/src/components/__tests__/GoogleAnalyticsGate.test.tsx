/**
 * GoogleAnalyticsGate 測試
 * 同意閘門預設啟用：未同意不載入，收到同意事件才載入；
 * requireConsent=false 才退回設了就載入。
 */
import { act, render } from "@testing-library/react";

import {
  GA_CONSENT_EVENT,
  GoogleAnalyticsGate,
  grantGaConsent,
  revokeGaConsent,
  shouldLoadGa,
} from "../GoogleAnalyticsGate";

jest.mock("next/script", () => ({
  __esModule: true,
  default: ({ id, src, nonce }: { id?: string; src?: string; nonce?: string }) =>
    id === "_next-ga" ? (
      <div data-testid="ga" data-nonce={nonce}>
        {src}
      </div>
    ) : id === "_next-ga-init" ? (
      <div data-testid="ga-init" data-nonce={nonce} />
    ) : null,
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

  it("renders GA immediately when requireConsent is false (opt-out fallback)", () => {
    const { getByTestId } = render(<GoogleAnalyticsGate gaId="G-TEST" requireConsent={false} />);
    expect(getByTestId("ga")).toHaveTextContent(
      "https://www.googletagmanager.com/gtag/js?id=G-TEST"
    );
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

  it("forwards the CSP nonce to both GA scripts", () => {
    const { getByTestId } = render(
      <GoogleAnalyticsGate gaId="G-TEST" nonce="test-nonce" requireConsent={false} />
    );
    expect(getByTestId("ga-init")).toHaveAttribute("data-nonce", "test-nonce");
    expect(getByTestId("ga")).toHaveAttribute("data-nonce", "test-nonce");
  });

  it("renders GA when consent was granted in a previous visit", () => {
    localStorage.setItem("ga_consent", "granted");
    const { getByTestId } = render(<GoogleAnalyticsGate gaId="G-TEST" requireConsent={true} />);
    expect(getByTestId("ga")).toBeInTheDocument();
  });
});

describe("grantGaConsent / revokeGaConsent", () => {
  const win = window as unknown as Record<string, unknown>;

  beforeEach(() => {
    localStorage.clear();
    delete win["ga-disable-G-TEST"];
    document.cookie = "_ga=abc; path=/";
    document.cookie = "_ga_XYZ=def; path=/";
    document.cookie = "_gid=ghi; path=/";
  });

  it("grant writes the signal, clears ga-disable and dispatches the event", () => {
    win["ga-disable-G-TEST"] = true;
    const onGrant = jest.fn();
    window.addEventListener(GA_CONSENT_EVENT, onGrant);
    grantGaConsent("G-TEST");
    window.removeEventListener(GA_CONSENT_EVENT, onGrant);
    expect(localStorage.getItem("ga_consent")).toBe("granted");
    expect(win["ga-disable-G-TEST"]).toBeUndefined();
    expect(onGrant).toHaveBeenCalledTimes(1);
  });

  it("revoke removes the signal, sets ga-disable and deletes GA cookies", () => {
    localStorage.setItem("ga_consent", "granted");
    revokeGaConsent("G-TEST");
    expect(localStorage.getItem("ga_consent")).toBeNull();
    expect(win["ga-disable-G-TEST"]).toBe(true);
    expect(document.cookie).not.toContain("_ga=");
    expect(document.cookie).not.toContain("_ga_XYZ=");
    expect(document.cookie).not.toContain("_gid=");
  });

  it("off then on in the same page restores GA (disable flag cleared)", () => {
    grantGaConsent("G-TEST");
    revokeGaConsent("G-TEST");
    expect(win["ga-disable-G-TEST"]).toBe(true);
    grantGaConsent("G-TEST");
    expect(win["ga-disable-G-TEST"]).toBeUndefined();
    expect(localStorage.getItem("ga_consent")).toBe("granted");
  });
});
