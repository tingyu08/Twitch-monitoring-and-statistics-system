import { render, screen } from "@testing-library/react";

import { PrivacyCategoriesSection } from "../PrivacyCategoriesSection";
import type { PrivacySettings } from "../../types";

// 警告 yellow-600/dark:yellow-400/80、載入錯誤 red-600/dark:red-400
// 在實際底色鏈（theme-card＋分類卡＋開關列）未達 AA，鎖加深後 token
describe("PrivacyCategoriesSection 對比 token（ACH）", () => {
  it("警告與載入錯誤淺/深 token 達 AA 階", () => {
    const settings = new Proxy({}, { get: () => false }) as PrivacySettings;
    render(
      <PrivacyCategoriesSection
        settings={settings}
        isSaving={false}
        consentLoaded
        consentLoadError
        onRetryLoad={() => {}}
        retryingLoad={false}
        onToggle={() => {}}
      />
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveClass("text-red-700", "dark:text-red-200");
    const warnings = screen.getAllByText(/Impact/);
    expect(warnings.length).toBeGreaterThan(0);
    for (const warning of warnings) {
      expect(warning).toHaveClass("text-yellow-800", "dark:text-yellow-400");
      expect(warning.className).not.toContain("yellow-400/80");
    }
  });
});
