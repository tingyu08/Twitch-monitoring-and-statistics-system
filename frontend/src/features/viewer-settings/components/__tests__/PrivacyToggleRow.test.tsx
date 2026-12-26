import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { PrivacyToggleRow } from "../PrivacyToggleRow";

/**
 * ADB：儲存中 busy 改 aria-disabled+guard 保焦點（原生 disabled 掉焦點）；
 * 未載入/未生效維持原生 disabled；說明+Impact 警告以 describedby 關聯。
 * jsdom 不模擬 disabled 掉焦點，故同時斷言 aria-disabled 與 not disabled，
 * 只斷言 toHaveFocus 會假綠。
 */
describe("PrivacyToggleRow (ADB)", () => {
  it("aria-disables while busy, keeps focus, and ignores clicks", async () => {
    const user = userEvent.setup();
    const onToggle = jest.fn();
    const { rerender } = render(
      <PrivacyToggleRow
        label="pause"
        description="pause desc"
        checked={false}
        disabled={false}
        onToggle={onToggle}
      />
    );
    const toggle = screen.getByRole("switch", { name: "pause" });
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <PrivacyToggleRow
        label="pause"
        description="pause desc"
        checked
        disabled={false}
        busy
        onToggle={onToggle}
      />
    );
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveFocus();
    fireEvent.click(toggle);
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveFocus();
  });

  it("blocks Enter key repeat so a held key cannot flip the switch after saving", () => {
    render(
      <PrivacyToggleRow
        label="pause"
        description="pause desc"
        checked={false}
        disabled={false}
        onToggle={() => {}}
      />
    );
    const toggle = screen.getByRole("switch", { name: "pause" });
    expect(fireEvent.keyDown(toggle, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(toggle, { key: "Enter", repeat: false })).toBe(true);
  });

  it("keeps native disabled when not loaded / not yet effective", () => {
    render(
      <PrivacyToggleRow
        label="collect"
        description="collect desc"
        checked={false}
        disabled
        busy
        onToggle={() => {}}
      >
        <div>not yet effective</div>
      </PrivacyToggleRow>
    );
    const toggle = screen.getByRole("switch", { name: "collect" });
    expect(toggle).toBeDisabled();
    expect(toggle).not.toHaveAttribute("aria-disabled");
  });

  it("describes the switch by its description and impact warning", () => {
    render(
      <PrivacyToggleRow
        label="collect"
        description="collect desc"
        checked={false}
        disabled={false}
        onToggle={() => {}}
      >
        <div>⚠️ impact warning</div>
      </PrivacyToggleRow>
    );
    const toggle = screen.getByRole("switch", { name: "collect" });
    const describedBy = toggle.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const description = document.getElementById(describedBy as string);
    expect(description).toHaveTextContent("collect desc");
    expect(description).toHaveTextContent("impact warning");
  });
});
