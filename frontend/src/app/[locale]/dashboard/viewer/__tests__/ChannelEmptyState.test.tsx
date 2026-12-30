import { act, render, screen } from "@testing-library/react";

import { ChannelEmptyState } from "../ChannelEmptyState";

interface MockUser {
  consentedAt?: string | null;
  grantedScopes?: string[] | null;
}
interface EmptyStateInput {
  error?: string;
  searchQuery?: string;
}

let mockUser: MockUser | null = null;
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => ({ user: mockUser }),
}));

function emptyState(input: EmptyStateInput = {}) {
  return (
    <ChannelEmptyState
      t={(key) => key}
      error={input.error ?? null}
      searchQuery={input.searchQuery ?? ""}
      onRetry={jest.fn()}
    />
  );
}
function renderEmptyState(input: EmptyStateInput = {}) {
  return render(emptyState(input));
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

describe("ChannelEmptyState 授權失效", () => {
  // 授權失效時追蹤清單不會同步，說成沒有追蹤或同步中都是錯的原因
  it.each([
    ["同意已久", "2026-01-01T00:00:00.000Z"],
    ["剛同意", new Date().toISOString()],
  ])("%s：說明授權失效，入口留給頁面上方的橫幅", (_name, consentedAt) => {
    mockUser = { consentedAt, grantedScopes: [] };
    renderEmptyState();

    expect(screen.getByText("viewer.followReauthRequired")).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it.each<[string, MockUser, EmptyStateInput, string]>([
    ["載入失敗", { grantedScopes: [] }, { error: "down" }, "viewer.loadFailed"],
    ["搜尋無結果", { grantedScopes: [] }, { searchQuery: "abc" }, "viewer.noChannels"],
    ["尚未同意", { consentedAt: null, grantedScopes: [] }, {}, "viewer.consentRequired"],
  ])("%s優先於授權失效", (_name, user, input, expected) => {
    mockUser = user;
    renderEmptyState(input);

    expect(screen.getByText(expected)).toBeInTheDocument();
    expect(screen.queryByText("viewer.followReauthRequired")).not.toBeInTheDocument();
  });

  it.each<[string, MockUser]>([
    ["授權有效", { grantedScopes: ["user:read:follows"] }],
    ["授權狀態未知", { grantedScopes: null }],
  ])("%s時維持沒有追蹤的說明", (_name, user) => {
    mockUser = user;
    renderEmptyState();

    expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
  });
});

describe("ChannelEmptyState 剛同意", () => {
  const MINUTE = 60_000;
  const start = Date.parse("2026-06-01T00:00:00.000Z");
  const consentedMinutesAgo = (minutes: number): MockUser => ({
    consentedAt: new Date(start - minutes * MINUTE).toISOString(),
  });

  beforeEach(() => {
    jest.useFakeTimers({ now: start });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function expectSyncing() {
    expect(screen.getByText("viewer.followSyncing")).toBeInTheDocument();
    expect(screen.queryByText("viewer.noFollowedChannels")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  }
  function expectNoFollows() {
    expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "viewer.exploreStreamers" })).toBeInTheDocument();
    expect(screen.queryByText("viewer.followSyncing")).not.toBeInTheDocument();
  }

  // 停留頁面很久才按同意：同意時間比元件掛載時間晚，也要算在同步中
  it("停在頁面上同意後改說同步中，逾時才說沒有追蹤", () => {
    mockUser = { consentedAt: null };
    const { rerender } = renderEmptyState();
    act(() => {
      jest.advanceTimersByTime(10 * MINUTE);
    });
    mockUser = { consentedAt: new Date().toISOString() };
    rerender(emptyState());
    expectSyncing();

    // 90 秒是依設定推算的最晚出現時間，另需留時間抓 Twitch
    act(() => {
      jest.advanceTimersByTime(2 * MINUTE);
    });
    expectSyncing();

    act(() => {
      jest.advanceTimersByTime(MINUTE);
    });
    expectNoFollows();
  });

  it("重新整理後沿用伺服器的同意時間，只等剩餘時間", () => {
    mockUser = consentedMinutesAgo(2);
    renderEmptyState();
    expectSyncing();

    act(() => {
      jest.advanceTimersByTime(MINUTE);
    });
    expectNoFollows();
  });

  it("同意已久時直接說沒有追蹤", () => {
    mockUser = consentedMinutesAgo(3);
    renderEmptyState();

    expectNoFollows();
  });

  it("瀏覽器時鐘慢一小時也不會一直停在同步中", () => {
    mockUser = consentedMinutesAgo(-60);
    renderEmptyState();
    expectSyncing();

    act(() => {
      jest.advanceTimersByTime(3 * MINUTE);
    });
    expectNoFollows();
  });

  it.each<[string, EmptyStateInput, string]>([
    ["載入失敗", { error: "down" }, "viewer.loadFailed"],
    ["搜尋無結果", { searchQuery: "abc" }, "viewer.noChannels"],
  ])("%s優先於同步中", (_name, input, expected) => {
    mockUser = consentedMinutesAgo(0);
    renderEmptyState(input);

    expect(screen.getByText(expected)).toBeInTheDocument();
    expect(screen.queryByText("viewer.followSyncing")).not.toBeInTheDocument();
  });
});
