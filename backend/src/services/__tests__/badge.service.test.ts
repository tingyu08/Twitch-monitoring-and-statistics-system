import { assignPrivate, fake } from "../../../test-helpers/private-access";
import { BadgeService } from "../badge.service";

describe("BadgeService", () => {
  let badgeService: BadgeService;

  beforeEach(() => {
    badgeService = new BadgeService();
  });

  const mockStats = fake<Parameters<BadgeService["checkBadges"]>[0]>({
    totalWatchTimeMinutes: 0,
    totalMessages: 0,
    trackingDays: 0,
    longestStreakDays: 0,
    updatedAt: new Date("2025-01-01"),
  });

  it("should return empty badges for zero stats", () => {
    const badges = badgeService.checkBadges(mockStats);
    expect(badges.filter((b) => b.progress > 0)).toHaveLength(0);
    expect(badges.every((b) => b.unlockedAt === undefined)).toBe(true);
  });

  it("should unlock 'newcomer' badge when watch time > 10m", () => {
    // 新人門檻 1 分鐘
    const stats = { ...mockStats, totalWatchTimeMinutes: 650 };
    const badges = badgeService.checkBadges(stats);

    const badge = badges.find((b) => b.id === "newcomer");
    expect(badge).toBeDefined();
    expect(badge?.progress).toBe(100);
    expect(badge?.unlockedAt).toBeDefined();
  });

  it("should calculate progress correctly for incomplete badges", () => {
    // 忠實觀眾門檻 10 小時 = 600 分鐘，300 分鐘 = 50%
    const stats = { ...mockStats, totalWatchTimeMinutes: 300 };
    const badges = badgeService.checkBadges(stats);

    const badge = badges.find((b) => b.id === "loyal-viewer");
    expect(badge).toBeDefined();
    expect(badge?.progress).toBe(50);
    expect(badge?.unlockedAt).toBeUndefined();
  });

  it("should unlock 'first-words' badge after 1 message", () => {
    const stats = { ...mockStats, totalMessages: 5 };
    const badges = badgeService.checkBadges(stats);

    const badge = badges.find((b) => b.id === "first-words");
    expect(badge?.unlockedAt).toBeDefined();
  });

  it("should unlock 'new-follower' badge after 1 tracking day", () => {
    const stats = { ...mockStats, trackingDays: 2 };
    const badges = badgeService.checkBadges(stats);

    const badge = badges.find((b) => b.id === "new-follower");
    expect(badge?.unlockedAt).toBeDefined();
  });

  it("should unlock 'streak-7' badge after 7 streak days", () => {
    const stats = { ...mockStats, longestStreakDays: 8 };
    const badges = badgeService.checkBadges(stats);

    const badge = badges.find((b) => b.id === "streak-7");
    expect(badge?.unlockedAt).toBeDefined();
  });

  it("treats missing thresholds as zero-target badges", () => {
    const originalBadges = badgeService["BADGES"];
    assignPrivate(badgeService, "BADGES", [
      { id: "wt", name: "WT", category: "watch-time" },
      { id: "msg", name: "MSG", category: "interaction" },
      { id: "loy", name: "LOY", category: "loyalty" },
      { id: "stk", name: "STK", category: "streak" },
    ]);

    const badges = badgeService.checkBadges({
      ...mockStats,
      totalWatchTimeMinutes: 1,
      totalMessages: 1,
      trackingDays: 1,
      longestStreakDays: 1,
    });

    expect(badges.every((b) => b.progress === 100)).toBe(true);
    assignPrivate(badgeService, "BADGES", originalBadges);
  });

  it("executes zero-target false branch before unlock override", () => {
    const originalBadges = badgeService["BADGES"];
    assignPrivate(badgeService, "BADGES", [{ id: "wt0", name: "WT0", category: "watch-time" }]);

    const badges = badgeService.checkBadges({ ...mockStats, totalWatchTimeMinutes: 0 });

    expect(badges[0]!.unlockedAt).toBeDefined();
    expect(badges[0]!.progress).toBe(100);
    assignPrivate(badgeService, "BADGES", originalBadges);
  });
});
