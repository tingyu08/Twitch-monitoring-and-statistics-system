import { StrictMode } from "react";
import { render, screen } from "@testing-library/react";

import { SettingsMessageBanner } from "../SettingsMessageBanner";
import type { SettingsMessage } from "../../types";

/**
 * ACU：常駐雙 live region。jsdom 證明不了 SR 真的播，只能鎖 DOM
 * 變動語意：region 先存在且不換節點、文字只進對應 region、
 * 同文案新訊息換橫幅節點（mutation 觸發重播）、同物件不換。
 */
describe("SettingsMessageBanner (ACU)", () => {
  it("renders both live regions empty before any message", () => {
    render(<SettingsMessageBanner message={null} />);

    const status = screen.getByRole("status");
    const alert = screen.getByRole("alert");
    expect(status).toBeEmptyDOMElement();
    expect(alert).toBeEmptyDOMElement();
    expect(status).toHaveAttribute("aria-live", "polite");
    // role=alert 已隱含 assertive，再加 aria-live 會讓 iOS
    // VoiceOver 雙播（MDN），鎖住不加。
    expect(alert).not.toHaveAttribute("aria-live");
  });

  it("keeps region nodes across success, clear, and error", () => {
    const success: SettingsMessage = { type: "success", text: "saved" };
    const failure: SettingsMessage = { type: "error", text: "failed" };
    const { rerender } = render(<SettingsMessageBanner message={null} />);
    const status = screen.getByRole("status");
    const alert = screen.getByRole("alert");

    rerender(<SettingsMessageBanner message={success} />);
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("saved");
    expect(alert).toBeEmptyDOMElement();

    rerender(<SettingsMessageBanner message={null} />);
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toBeEmptyDOMElement();
    expect(alert).toBeEmptyDOMElement();

    rerender(<SettingsMessageBanner message={failure} />);
    expect(screen.getByRole("alert")).toBe(alert);
    expect(alert).toHaveTextContent("failed");
    expect(status).toBeEmptyDOMElement();
    // 文字永遠只有一份（不用 sr-only 鏡像）。
    expect(screen.getAllByText("failed")).toHaveLength(1);
  });

  it("replaces the banner node when the same text is sent again", () => {
    const first: SettingsMessage = { type: "success", text: "saved" };
    const second: SettingsMessage = { type: "success", text: "saved" };
    const { rerender } = render(<SettingsMessageBanner message={first} />);
    const status = screen.getByRole("status");
    const firstBanner = screen.getByText("saved");

    rerender(<SettingsMessageBanner message={second} />);

    // region 不換、橫幅換新節點：同文案連發也要有 mutation 重播。
    expect(screen.getByRole("status")).toBe(status);
    expect(screen.getByText("saved")).not.toBe(firstBanner);
    expect(screen.getAllByText("saved")).toHaveLength(1);
  });

  it("does not replace the banner node for the same message object", () => {
    const message: SettingsMessage = { type: "error", text: "failed" };
    const { rerender } = render(<SettingsMessageBanner message={message} />);
    const banner = screen.getByText("failed");

    rerender(<SettingsMessageBanner message={message} className="mb-6" />);

    // 無關的父層重 render 不得換節點，否則會無故重播。
    expect(screen.getByText("failed")).toBe(banner);
  });

  it("renders a single copy under StrictMode", () => {
    render(
      <StrictMode>
        <SettingsMessageBanner message={{ type: "success", text: "saved" }} />
      </StrictMode>
    );

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByText("saved")).toHaveLength(1);
  });
});
