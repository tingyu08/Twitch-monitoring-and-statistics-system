import { render, screen } from "@testing-library/react";

import { MessageStatsSummary } from "../MessageStatsSummary";
import type { MessageStatsSummary as SummaryType } from "@/lib/api/viewer";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en-US",
}));

const summary: SummaryType = {
  totalMessages: 12,
  avgMessagesPerStream: 6,
  mostActiveDate: "2025-01-01",
  mostActiveDateCount: 10,
  lastMessageAt: "2025-01-02",
};

// ADJ：lastMessageAt 壞字串印 "-" 不印 Invalid Date（此前無直接測試）
describe("MessageStatsSummary (ADJ)", () => {
  it("formats lastMessageAt as a UTC date", () => {
    render(<MessageStatsSummary summary={summary} />);
    expect(screen.getByText("1/2/2025")).toBeInTheDocument();
  });

  it("shows dash instead of Invalid Date for a bad lastMessageAt", () => {
    const { container } = render(
      <MessageStatsSummary summary={{ ...summary, lastMessageAt: "not-a-date" }} />
    );
    expect(container.textContent).not.toContain("Invalid Date");
    expect(screen.getByText("-")).toBeInTheDocument();
  });
});
