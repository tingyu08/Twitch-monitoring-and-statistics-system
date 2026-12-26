import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DisplayPreferences } from "../DisplayPreferences";

const mockTogglePreference = jest.fn();

jest.mock("../../hooks/useUiPreferences", () => ({
  PREFERENCE_ITEMS: [
    { key: "showSummaryCards", icon: "A" },
    { key: "showTimeSeriesChart", icon: "B" },
    { key: "showHeatmapChart", icon: "C" },
    { key: "showSubscriptionChart", icon: "D" },
  ],
  useUiPreferences: () => ({
    preferences: {
      showSummaryCards: true,
      showTimeSeriesChart: false,
      showHeatmapChart: true,
      showSubscriptionChart: false,
    },
    togglePreference: mockTogglePreference,
  }),
}));

describe("DisplayPreferences internal preferences", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("falls back to useUiPreferences when controlled props are omitted", async () => {
    const user = userEvent.setup();

    render(<DisplayPreferences compact />);

    await user.click(screen.getByTestId("display-preferences-button"));
    await user.click(screen.getByLabelText("summaryCards"));

    expect(mockTogglePreference).toHaveBeenCalledWith("showSummaryCards");
    expect(screen.getByText("(2/4)")).toBeInTheDocument();
  });

  // AAU：鎖住現況——preferences/onToggle 各自獨立 fallback，不成對要求。
  // 只給 preferences 時點擊寫入 internal 狀態、畫面不變（列殘餘）。
  it("uses internal toggle when only controlled preferences are given", async () => {
    const user = userEvent.setup();

    render(
      <DisplayPreferences
        compact
        preferences={{
          showSummaryCards: true,
          showTimeSeriesChart: true,
          showHeatmapChart: true,
          showSubscriptionChart: true,
        }}
      />
    );

    // ADA：計數 span 在 bg-gray-800/hover gray-700 鈕內，
    // gray-400 hover 僅 3.96，須 gray-300
    expect(screen.getByText("(4/4)")).toHaveClass("text-gray-300");
    await user.click(screen.getByTestId("display-preferences-button"));
    await user.click(screen.getByLabelText("summaryCards"));

    expect(mockTogglePreference).toHaveBeenCalledWith("showSummaryCards");
    expect(screen.getByText("(4/4)")).toBeInTheDocument();
  });

  it("uses internal preferences when only onToggle is given", async () => {
    const onToggle = jest.fn();
    const user = userEvent.setup();

    render(<DisplayPreferences compact onToggle={onToggle} />);

    expect(screen.getByText("(2/4)")).toBeInTheDocument();
    await user.click(screen.getByTestId("display-preferences-button"));
    await user.click(screen.getByLabelText("summaryCards"));

    expect(onToggle).toHaveBeenCalledWith("showSummaryCards");
    expect(mockTogglePreference).not.toHaveBeenCalled();
  });
});
