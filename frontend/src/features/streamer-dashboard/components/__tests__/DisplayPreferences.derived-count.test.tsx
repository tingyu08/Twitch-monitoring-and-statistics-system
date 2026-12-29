import { render, screen } from "@testing-library/react";
import { DisplayPreferences } from "../DisplayPreferences";
import type { UiPreferences } from "../../hooks/useUiPreferences";

// 計數總數/可見數由 PREFERENCE_ITEMS 衍生，不寫死 4、不用
// Object.values(preferences)。mock 模組把項目縮成 3 項、四個偏好
// 全 true：衍生應顯示 (3/3)；寫死 4 變 (3/4)，Object.values 變 (4/3)。
jest.mock("../../hooks/useUiPreferences", () => {
  const actual = jest.requireActual("../../hooks/useUiPreferences");
  return {
    ...actual,
    PREFERENCE_ITEMS: actual.PREFERENCE_ITEMS.slice(0, 3),
  };
});

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
  useLocale: () => "en",
}));

describe("DisplayPreferences derived count (ADL)", () => {
  it("shows (3/3) when PREFERENCE_ITEMS has 3 items and all preferences true", () => {
    const prefs: UiPreferences = {
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: true,
      showGameStatsChart: true,
    };
    render(<DisplayPreferences preferences={prefs} onToggle={jest.fn()} />);
    expect(screen.getByText(/\(3\/3\)/)).toBeInTheDocument();
  });
});
