import { maskChannelStats, maskLifetimeStats, maskMessageStats } from "../privacy-masking.service";
import { DEFAULT_COLLECT_SETTINGS, hasValidConsent } from "../privacy-consent.service";

const allOn = { ...DEFAULT_COLLECT_SETTINGS };

function lifetime() {
  return {
    channelId: "c1",
    channelName: "chan",
    lifetimeStats: {
      watchTime: {
        totalMinutes: 600,
        totalHours: 10,
        avgSessionMinutes: 60,
        firstWatchedAt: "2026-01-01T00:00:00.000Z",
        lastWatchedAt: "2026-02-01T00:00:00.000Z",
      },
      messages: {
        totalMessages: 100,
        chatMessages: 80,
        subscriptions: 5,
        cheers: 3,
        totalBits: 500,
      },
      loyalty: { trackingDays: 30, longestStreakDays: 7, currentStreakDays: 2 },
      activity: {
        activeDaysLast30: 10,
        activeDaysLast90: 20,
        mostActiveMonth: "2026-01",
        mostActiveMonthCount: 50,
      },
      rankings: { watchTimePercentile: 90, messagePercentile: 80 },
    },
    badges: [{ id: "b1" }],
    radarScores: {
      watchTime: 10,
      interaction: 20,
      loyalty: 30,
      activity: 40,
      contribution: 50,
      community: 60,
    },
  };
}

describe("privacy masking", () => {
  it("all switches on: no masking, no hidden sections", () => {
    const result = maskLifetimeStats(lifetime(), allOn);
    expect(result.hiddenSections).toEqual([]);
    expect(result.lifetimeStats?.rankings.watchTimePercentile).toBe(90);
  });

  it("each display switch masks only its own section", () => {
    const result = maskLifetimeStats(lifetime(), {
      ...allOn,
      collectMonthlyAggregates: false,
      collectInteractions: false,
      collectBadgeProgress: false,
      collectRankings: false,
      collectRadarAnalysis: false,
    });
    expect(result.hiddenSections).toEqual([
      "monthlyAggregates",
      "interactions",
      "rankings",
      "badges",
      "radar",
    ]);
    expect(result.lifetimeStats?.activity.mostActiveMonth).toBeNull();
    expect(result.lifetimeStats?.messages.subscriptions).toBe(0);
    expect(result.lifetimeStats?.messages.chatMessages).toBe(80);
    expect(result.lifetimeStats?.rankings.watchTimePercentile).toBe(0);
    expect(result.badges).toEqual([]);
    expect(result.radarScores?.watchTime).toBe(0);
    // 雷達只由雷達開關控制：月度關閉不交叉遮罩雷達觀看維度已由上行涵蓋
    expect(result.lifetimeStats?.watchTime.totalMinutes).toBe(600);
  });

  it("footprint off masks everything and takes priority", () => {
    const result = maskLifetimeStats(lifetime(), { ...allOn, collectFootprintData: false });
    expect(result.hiddenSections).toEqual(["footprint"]);
    expect(result.lifetimeStats?.watchTime.totalMinutes).toBe(0);
    expect(result.channelName).toBe("chan");
  });

  it("masking does not mutate the cached original", () => {
    const original = lifetime();
    maskLifetimeStats(original, { ...allOn, collectRankings: false });
    expect(original.lifetimeStats.rankings.watchTimePercentile).toBe(90);
  });

  it("message stats: interactions and frequency mask separately", () => {
    const input = {
      summary: {
        totalMessages: 100,
        avgMessagesPerStream: 10,
        mostActiveDate: "2026-01-01",
        mostActiveDateCount: 20,
        lastMessageAt: "2026-02-01",
      },
      interactionBreakdown: {
        chatMessages: 80,
        subscriptions: 5,
        cheers: 3,
        giftSubs: 1,
        raids: 1,
        totalBits: 500,
      },
      dailyBreakdown: [
        { date: "2026-01-01", totalMessages: 20, chatMessages: 15, subscriptions: 2, cheers: 1 },
      ],
    };
    const result = maskMessageStats(input, {
      ...allOn,
      collectInteractions: false,
      collectInteractionFrequency: false,
    });
    expect(result.hiddenSections).toEqual(["interactions", "interactionFrequency"]);
    expect(result.interactionBreakdown.totalBits).toBe(0);
    expect(result.interactionBreakdown.chatMessages).toBe(80);
    expect(result.summary.avgMessagesPerStream).toBe(0);
    expect(result.summary.mostActiveDate).toBeNull();
    expect(result.dailyBreakdown[0]?.totalMessages).toBe(0);
    expect(input.dailyBreakdown[0]?.totalMessages).toBe(20);
  });

  it("channel stats: distribution masks daily watch hours only", () => {
    const input = {
      dailyStats: [{ date: "2026-01-01", watchHours: 2.5, messageCount: 10, emoteCount: 3 }],
    };
    const result = maskChannelStats(input, {
      ...allOn,
      collectWatchTimeDistribution: false,
      collectInteractionFrequency: false,
    });
    expect(result.hiddenSections).toEqual(["watchTimeDistribution", "interactionFrequency"]);
    expect(result.dailyStats[0]).toEqual({
      date: "2026-01-01",
      watchHours: 0,
      messageCount: 0,
      emoteCount: 3,
    });
    expect(input.dailyStats[0]?.watchHours).toBe(2.5);
  });
});

describe("hasValidConsent", () => {
  const at = new Date("2026-01-01T00:00:00Z");
  afterEach(() => {
    delete process.env.CONSENT_MODE;
  });

  it("explicit default: old login-written version is not valid consent", () => {
    expect(hasValidConsent(at, 1)).toBe(false);
    expect(hasValidConsent(at, null)).toBe(false);
    expect(hasValidConsent(at, 2)).toBe(true);
    expect(hasValidConsent(null, 2)).toBe(false);
  });

  it("login rollback mode accepts old version, explicit again invalidates it", () => {
    process.env.CONSENT_MODE = "login";
    expect(hasValidConsent(at, 1)).toBe(true);
    process.env.CONSENT_MODE = "explicit";
    expect(hasValidConsent(at, 1)).toBe(false);
  });
});
