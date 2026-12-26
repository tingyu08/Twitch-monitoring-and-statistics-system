import { act, fireEvent, render, screen } from "@testing-library/react";

import { GA_CONSENT_EVENT } from "@/components/GoogleAnalyticsGate";
import { GaConsentSection } from "../GaConsentSection";

const win = window as unknown as Record<string, unknown>;

describe("GaConsentSection", () => {
  const originalGaId = process.env.NEXT_PUBLIC_GA_ID;

  beforeEach(() => {
    localStorage.clear();
    delete win["ga-disable-G-TEST"];
    process.env.NEXT_PUBLIC_GA_ID = "G-TEST";
  });

  afterAll(() => {
    if (originalGaId === undefined) {
      delete process.env.NEXT_PUBLIC_GA_ID;
    } else {
      process.env.NEXT_PUBLIC_GA_ID = originalGaId;
    }
  });

  it("renders nothing without a GA id", () => {
    delete process.env.NEXT_PUBLIC_GA_ID;
    const { container } = render(<GaConsentSection />);
    expect(container.firstChild).toBeNull();
  });

  it("defaults off, toggling on grants and toggling off revokes", () => {
    render(<GaConsentSection />);
    const toggle = screen.getByRole("switch");
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem("ga_consent")).toBe("granted");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem("ga_consent")).toBeNull();
    expect(win["ga-disable-G-TEST"]).toBe(true);

    // 同頁再開啟要清掉停用旗標，GA 才會恢復
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(win["ga-disable-G-TEST"]).toBeUndefined();
  });

  it("starts on when consent was granted before", () => {
    localStorage.setItem("ga_consent", "granted");
    render(<GaConsentSection />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  });

  it("syncs when the banner grants GA consent", () => {
    render(<GaConsentSection />);
    const toggle = screen.getByRole("switch");
    expect(toggle).toHaveAttribute("aria-checked", "false");

    act(() => {
      localStorage.setItem("ga_consent", "granted");
      window.dispatchEvent(new Event(GA_CONSENT_EVENT));
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });
});
