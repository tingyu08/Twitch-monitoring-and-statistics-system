import { render, screen } from "@testing-library/react";

import { TrackingDaysCard } from "../TrackingDaysCard";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values?.date ? `${key}:${values.date}` : key,
  useLocale: () => "en-US",
}));

// ADJ：startDate 壞字串/非字串印 "-"（原 try/catch 死碼照印
// Invalid Date；lifetime-stats 守衛未驗 firstWatchedAt 型別）
describe("TrackingDaysCard (ADJ)", () => {
  it("formats startDate as a UTC date", () => {
    render(<TrackingDaysCard days={30} startDate="2025-01-02" />);
    expect(screen.getByText("since:1/2/2025")).toBeInTheDocument();
  });

  it("shows dash instead of Invalid Date for bad startDate values", () => {
    for (const bad of ["not-a-date", null, 0 as unknown as string]) {
      const { container, unmount } = render(<TrackingDaysCard days={30} startDate={bad} />);
      expect(container.textContent).not.toContain("Invalid Date");
      expect(screen.getByText("since:-")).toBeInTheDocument();
      unmount();
    }
  });
});
