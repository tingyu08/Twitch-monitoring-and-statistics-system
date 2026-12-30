import { render, screen } from "@testing-library/react";

import { ChannelEmptyState } from "../ChannelEmptyState";

interface MockUser {
  consentedAt?: string | null;
}
interface EmptyStateInput {
  error?: string;
  searchQuery?: string;
}

let mockUser: MockUser | null = null;
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => ({ user: mockUser }),
}));

function renderEmptyState(input: EmptyStateInput = {}) {
  render(
    <ChannelEmptyState
      t={(key) => key}
      error={input.error ?? null}
      searchQuery={input.searchQuery ?? ""}
      onRetry={jest.fn()}
    />
  );
}

describe("ChannelEmptyState 尚未同意", () => {
  it("說明尚未同意並連到同意設定，不說沒有追蹤", () => {
    mockUser = { consentedAt: null };
    renderEmptyState();

    expect(screen.getByText("viewer.consentRequired")).toBeInTheDocument();
    expect(screen.queryByText("viewer.noFollowedChannels")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "viewer.exploreStreamers" })).toBeNull();
    expect(screen.getByRole("link", { name: "viewer.reviewConsent" })).toHaveAttribute(
      "href",
      "/dashboard/viewer/settings?mode=privacy"
    );
  });

  it.each<[string, MockUser]>([
    ["已同意", { consentedAt: "2026-01-01T00:00:00.000Z" }],
    ["缺欄位（未知）", {}],
  ])("%s時維持沒有追蹤的說明", (_name, user) => {
    mockUser = user;
    renderEmptyState();

    expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "viewer.exploreStreamers" })).toBeInTheDocument();
    expect(screen.queryByText("viewer.consentRequired")).not.toBeInTheDocument();
  });

  it.each<[string, EmptyStateInput, string]>([
    ["載入失敗", { error: "down" }, "viewer.loadFailed"],
    ["搜尋無結果", { searchQuery: "abc" }, "viewer.noChannels"],
  ])("%s優先於尚未同意", (_name, input, expected) => {
    mockUser = { consentedAt: null };
    renderEmptyState(input);

    expect(screen.getByText(expected)).toBeInTheDocument();
    expect(screen.queryByText("viewer.consentRequired")).not.toBeInTheDocument();
  });
});
