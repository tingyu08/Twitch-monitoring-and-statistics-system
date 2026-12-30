/**
 * 回應守衛單元測試 + 覆蓋守門。
 *
 * lib/api 的 httpClient 呼叫共 40 處，其中 32 處帶 validate
 * 守衛（分母定義：呼叫點切分方式見下方掃描）；其餘 8 處不消費
 * 回應（void），守衛
 * 只會在操作已成功後誤報失敗，明列豁免並由下方掃描鎖定：
 * 新增 httpClient 呼叫沒帶 validate、又不在豁免清單，測試就紅。
 */
import { readFileSync, readdirSync } from "fs";
import { join } from "path";

import { isDashboardLayoutResponse } from "../dashboard-layout";
import { isLifetimeStatsResponse } from "../lifetime-stats";
import {
  isBitsRevenueArray,
  isRevenueOverview,
  isSubscriptionRevenueArray,
  isTopSupporterArray,
} from "../revenue";
import {
  isChannelSettings,
  isClipResponse,
  isGameSearchResultArray,
  isGameStatsArray,
  isHeatmapResponse,
  isStreamerSummary,
  isStreamTemplateArray,
  isSubscriptionTrendResponse,
  isTimeSeriesResponse,
  isVideoResponse,
} from "../streamer";
import {
  isChannelDetailResponse,
  isDataSummaryResponse,
  isFollowedChannelsResponse,
  isHourlyViewerStatArray,
  isListenChannelsResponse,
  isPrivacySettingsResponse,
  isPrivacySettingsUpdateResponse,
  isPublicClipResponse,
  isPublicVideoResponse,
  isViewerConsentResponse,
} from "../viewer";

describe("ZQ 回應守衛：形狀全錯擋下、子集 mock 放行", () => {
  it.each([
    [
      "summary",
      isStreamerSummary,
      { range: "30d", totalStreamHours: 0, totalStreamSessions: 0, avgStreamDurationMinutes: 0 },
    ],
    ["time-series", isTimeSeriesResponse, { range: "30d", data: [] }],
    ["heatmap", isHeatmapResponse, { range: "30d", data: [] }],
    [
      "subscription-trend",
      isSubscriptionTrendResponse,
      { range: "30d", data: [], hasExactData: false },
    ],
    ["game-stats", isGameStatsArray, []],
    ["videos", isVideoResponse, { data: [], total: 0, totalPages: 1 }],
    ["clips", isClipResponse, { data: [], totalPages: 1 }],
    ["settings", isChannelSettings, { title: "t", tags: ["a"] }],
    ["games/search", isGameSearchResultArray, [{ id: "1", name: "g" }]],
    ["templates", isStreamTemplateArray, [{ id: "1", templateName: "t", tags: [] }]],
    [
      "revenue overview",
      isRevenueOverview,
      {
        subscriptions: { estimatedMonthlyRevenue: 0 },
        bits: { estimatedRevenue: 0, totalBits: 0 },
        totalEstimatedRevenue: 0,
      },
    ],
    ["revenue subscriptions", isSubscriptionRevenueArray, []],
    ["revenue bits", isBitsRevenueArray, []],
    ["top-supporters", isTopSupporterArray, []],
    ["dashboard-layout", isDashboardLayoutResponse, { layout: null }],
    [
      "lifetime-stats",
      isLifetimeStatsResponse,
      {
        lifetimeStats: {
          watchTime: { totalMinutes: 0 },
          messages: { totalMessages: 0, chatMessages: 0 },
          loyalty: {},
          activity: { mostActiveMonthCount: 0 },
          rankings: { watchTimePercentile: 0, messagePercentile: 0 },
        },
        badges: [],
        radarScores: {
          watchTime: 0,
          interaction: 0,
          loyalty: 0,
          activity: 0,
          contribution: 0,
          community: 0,
        },
      },
    ],
    ["channels", isFollowedChannelsResponse, []],
    ["consent", isViewerConsentResponse, { viewerId: "v", consentedAt: "2026-01-01" }],
    ["privacy settings", isPrivacySettingsResponse, { pauseCollection: false }],
    ["privacy settings update", isPrivacySettingsUpdateResponse, { success: true }],
    ["data-summary", isDataSummaryResponse, { totalMessages: 0 }],
    ["listen-channels", isListenChannelsResponse, { success: true, listening: [] }],
    ["public videos", isPublicVideoResponse, { data: [], total: 0 }],
    ["public clips", isPublicClipResponse, { data: [] }],
    ["stream-hourly", isHourlyViewerStatArray, []],
    [
      "channel-detail",
      isChannelDetailResponse,
      { channelStats: { dailyStats: [] }, messageStats: null },
    ],
  ])("%s：子集形狀放行、{} 與非物件擋下", (_name, guard, subset) => {
    expect(guard(subset)).toBe(true);
    expect(guard({})).toBe(false);
    expect(guard(null)).toBe(false);
    expect(guard("<html>")).toBe(false);
  });

  // dailyBreakdown 非物件陣列擋下（放行會讓 recharts 尺寸
  // 到達後延遲 throw、輪詢每輪錯誤卡重播）。messageStats
  // 存在時 summary 必填（缺失整頁 throw），base 帶合法 summary
  // 才測得到 dailyBreakdown 本身；messageStats 缺席/null 放行。
  it("channel-detail dailyBreakdown 非物件陣列擋下", () => {
    const base = { channelStats: { dailyStats: [] } };
    const summary = { totalMessages: 0, avgMessagesPerStream: 0 };
    expect(isChannelDetailResponse(base)).toBe(true);
    expect(isChannelDetailResponse({ ...base, messageStats: null })).toBe(true);
    expect(isChannelDetailResponse({ ...base, messageStats: {} })).toBe(false);
    expect(isChannelDetailResponse({ ...base, messageStats: { summary } })).toBe(true);
    expect(
      isChannelDetailResponse({ ...base, messageStats: { summary, dailyBreakdown: [] } })
    ).toBe(true);
    expect(
      isChannelDetailResponse({ ...base, messageStats: { summary, dailyBreakdown: {} } })
    ).toBe(false);
    expect(
      isChannelDetailResponse({ ...base, messageStats: { summary, dailyBreakdown: "abc" } })
    ).toBe(false);
    expect(
      isChannelDetailResponse({ ...base, messageStats: { summary, dailyBreakdown: [null] } })
    ).toBe(false);
  });

  // dailyStats 逐筆分級。date/watchHours 必填（裸 slice 與
  // reduce 串接/NaN），messageCount/emoteCount 存在才驗。
  it("channel-detail dailyStats 逐筆欄位分級", () => {
    const good = { date: "2026-03-10", watchHours: 2, messageCount: 5, emoteCount: 1 };
    const wrap = (dailyStats: unknown) => ({ channelStats: { dailyStats } });
    expect(isChannelDetailResponse(wrap([good]))).toBe(true);
    expect(isChannelDetailResponse(wrap([{ date: good.date, watchHours: 2 }]))).toBe(true);
    expect(isChannelDetailResponse(wrap([{ ...good, date: 20260310 }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, date: null }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ watchHours: 2 }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, watchHours: "2" }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ date: good.date }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, messageCount: "5" }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, emoteCount: null }]))).toBe(false);
  });

  // channel 存在才驗欄位型別，缺/null/{} 子集放行。
  it("channel-detail channel 欄位存在才驗", () => {
    const wrap = (channel: unknown) => ({ channelStats: { dailyStats: [], channel } });
    expect(isChannelDetailResponse(wrap(undefined))).toBe(true);
    expect(isChannelDetailResponse(wrap(null))).toBe(true);
    expect(isChannelDetailResponse(wrap({}))).toBe(true);
    expect(isChannelDetailResponse(wrap({ displayName: "x", avatarUrl: null }))).toBe(true);
    expect(isChannelDetailResponse(wrap("abc"))).toBe(false);
    expect(isChannelDetailResponse(wrap({ displayName: {} }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ name: 42 }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ avatarUrl: {} }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ isLive: "false" }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ isLive: true }))).toBe(true);
  });

  // messageStats.summary 必填與欄位分級。
  // interactionBreakdown 驗容器（合約物件過、陣列擋、缺席放行）。
  it("channel-detail messageStats summary 分級", () => {
    const base = { channelStats: { dailyStats: [] } };
    const summary = {
      totalMessages: 12,
      avgMessagesPerStream: 6,
      mostActiveDate: "2026-03-10",
      mostActiveDateCount: 10,
      lastMessageAt: null,
    };
    const wrap = (s: unknown) => ({ ...base, messageStats: { summary: s } });
    expect(isChannelDetailResponse(wrap(summary))).toBe(true);
    expect(
      isChannelDetailResponse({
        ...base,
        messageStats: {
          summary,
          dailyBreakdown: [],
          interactionBreakdown: { chatMessages: 12 },
        },
      })
    ).toBe(true);
    // 舊 e2e 陣列形狀假顯示無資料，改擋
    expect(
      isChannelDetailResponse({
        ...base,
        messageStats: { summary, dailyBreakdown: [], interactionBreakdown: [{ type: "chat" }] },
      })
    ).toBe(false);
    expect(isChannelDetailResponse(wrap({ avgMessagesPerStream: 6 }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ totalMessages: 12 }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ ...summary, totalMessages: "12" }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ ...summary, mostActiveDate: {} }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ ...summary, lastMessageAt: {} }))).toBe(false);
    expect(isChannelDetailResponse(wrap({ ...summary, mostActiveDateCount: "10" }))).toBe(false);
  });

  // viewerTrends 逐筆分級（DaySessionsDialog 在 boundary
  // 外裸用三數值與 title/category）。
  it("channel-detail viewerTrends 逐筆欄位分級", () => {
    const base = { channelStats: { dailyStats: [] } };
    const good = {
      date: "2026-03-10",
      avgViewers: 10,
      peakViewers: 20,
      durationHours: 2,
      title: "t",
      category: "c",
      sessionId: "s1",
    };
    const wrap = (viewerTrends: unknown) => ({ ...base, viewerTrends });
    expect(isChannelDetailResponse(wrap([good]))).toBe(true);
    expect(isChannelDetailResponse(wrap(null))).toBe(true);
    expect(
      isChannelDetailResponse(
        wrap([{ date: good.date, avgViewers: 1, peakViewers: 2, durationHours: 3 }])
      )
    ).toBe(true);
    expect(isChannelDetailResponse(wrap([{ ...good, date: 20260310 }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, avgViewers: undefined }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, peakViewers: "20" }]))).toBe(false);
    const { durationHours: _omit, ...noDuration } = good;
    expect(isChannelDetailResponse(wrap([noDuration]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, title: {} }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, category: {} }]))).toBe(false);
    expect(isChannelDetailResponse(wrap([{ ...good, sessionId: 1 }]))).toBe(false);
    // hasViewerSamples 缺欄（舊後端）由 good 涵蓋；存在時必須是布林，
    // 否則沒有採樣的場次會被當成有資料顯示 0 人
    expect(isChannelDetailResponse(wrap([{ ...good, hasViewerSamples: false }]))).toBe(true);
    expect(isChannelDetailResponse(wrap([{ ...good, hasViewerSamples: "no" }]))).toBe(false);
  });

  // 公開與 /me videos/clips 逐筆分級。viewCount/url/日期/
  // clip duration 必填，title 等存在才驗，thumbnailUrl 可 null。
  it("videos/clips 逐筆欄位分級（公開與 /me）", () => {
    const video = {
      twitchVideoId: "v1",
      title: "t",
      url: "https://twitch.tv/videos/v1",
      thumbnailUrl: null,
      viewCount: 10,
      duration: "1h",
      publishedAt: "2026-03-10T00:00:00.000Z",
      createdAt: "2026-03-10T00:00:00.000Z",
    };
    const clip = {
      twitchClipId: "c1",
      title: "t",
      url: "https://clips.twitch.tv/c1",
      thumbnailUrl: null,
      viewCount: 5,
      duration: 30,
      createdAt: "2026-03-10T00:00:00.000Z",
      creatorName: null,
    };
    const { title: _t, ...videoNoTitle } = video;
    const { publishedAt: _p, ...videoNoPublished } = video;
    const { createdAt: _c, ...clipNoCreated } = clip;
    // 公開端：缺 title/thumbnailUrl null 放行，/me video 缺
    // publishedAt、/me clip 缺 createdAt 放行（UI 未讀）
    expect(isPublicVideoResponse({ data: [videoNoTitle] })).toBe(true);
    expect(isPublicClipResponse({ data: [clip] })).toBe(true);
    expect(isVideoResponse({ data: [videoNoPublished], totalPages: 1 })).toBe(true);
    expect(isClipResponse({ data: [clipNoCreated], totalPages: 1 })).toBe(true);
    // viewCount 缺/null/字串整頁 throw 或假值，擋
    for (const guard of [isPublicVideoResponse, isVideoResponse]) {
      expect(guard({ data: [{ ...video, viewCount: undefined }], totalPages: 1 })).toBe(false);
      expect(guard({ data: [{ ...video, viewCount: null }], totalPages: 1 })).toBe(false);
      expect(guard({ data: [{ ...video, viewCount: "10" }], totalPages: 1 })).toBe(false);
    }
    expect(isPublicClipResponse({ data: [{ ...clip, viewCount: "5" }] })).toBe(false);
    expect(isPublicClipResponse({ data: [{ ...clip, duration: "30" }] })).toBe(false);
    expect(isClipResponse({ data: [{ ...clip, duration: "30" }], totalPages: 1 })).toBe(false);
    // url 缺、公開 video 缺 publishedAt、title 物件、thumbnailUrl 數字擋
    const { url: _u, ...videoNoUrl } = video;
    expect(isPublicVideoResponse({ data: [videoNoUrl] })).toBe(false);
    expect(isPublicVideoResponse({ data: [videoNoPublished] })).toBe(false);
    expect(isPublicVideoResponse({ data: [{ ...video, title: {} }] })).toBe(false);
    expect(isPublicVideoResponse({ data: [{ ...video, thumbnailUrl: 42 }] })).toBe(false);
    // /me totalPages 必填（缺值下一頁永遠可按）
    expect(isVideoResponse({ data: [video] })).toBe(false);
    expect(isClipResponse({ data: [clip] })).toBe(false);
  });

  // revenue overview 巢狀欄位分級。金額/totalBits 必填，
  // child 欄位存在才驗且拒 null，缺 tier 子集放行。
  it("revenue overview 巢狀欄位分級", () => {
    const good = {
      subscriptions: {
        current: 120,
        estimatedMonthlyRevenue: 612.5,
        tier1: 100,
        tier2: 15,
        tier3: 5,
      },
      bits: { totalBits: 8750, estimatedRevenue: 87.5, eventCount: 42 },
      totalEstimatedRevenue: 700,
    };
    expect(isRevenueOverview(good)).toBe(true);
    expect(isRevenueOverview({ ...good, stale: true })).toBe(true);
    expect(
      isRevenueOverview({
        subscriptions: { estimatedMonthlyRevenue: 0 },
        bits: { estimatedRevenue: 0, totalBits: 0 },
        totalEstimatedRevenue: 0,
      })
    ).toBe(true);
    // 舊明文放行形狀 render 必 throw，改擋
    expect(isRevenueOverview({ subscriptions: {}, bits: {}, totalEstimatedRevenue: 0 })).toBe(
      false
    );
    expect(isRevenueOverview({ totalEstimatedRevenue: 1 })).toBe(false);
    expect(isRevenueOverview({ ...good, subscriptions: undefined })).toBe(false);
    expect(
      isRevenueOverview({
        ...good,
        subscriptions: { ...good.subscriptions, estimatedMonthlyRevenue: "612.5" },
      })
    ).toBe(false);
    expect(isRevenueOverview({ ...good, bits: { estimatedRevenue: 1 } })).toBe(false);
    expect(isRevenueOverview({ ...good, bits: { ...good.bits, estimatedRevenue: null } })).toBe(
      false
    );
    // totalEstimatedRevenue 已 deprecated、UI 不讀，缺欄放行；
    // monthToDate 缺欄（舊後端）放行、null 擋下；內層 subscriptionRevenue
    // 可為 null，其餘缺欄或型別錯擋下
    expect(isRevenueOverview({ ...good, totalEstimatedRevenue: undefined })).toBe(true);
    const monthToDate = {
      startDate: "2026-03-01",
      endDate: "2026-03-15",
      days: 15,
      snapshotDays: 2,
      subscriptionRevenue: 300,
      totalRevenue: 387.5,
    };
    expect(isRevenueOverview({ ...good, monthToDate })).toBe(true);
    expect(
      isRevenueOverview({ ...good, monthToDate: { ...monthToDate, subscriptionRevenue: null } })
    ).toBe(true);
    expect(
      isRevenueOverview({ ...good, monthToDate: { ...monthToDate, totalRevenue: "387.5" } })
    ).toBe(false);
    expect(isRevenueOverview({ ...good, monthToDate: { totalRevenue: 1 } })).toBe(false);
    expect(isRevenueOverview({ ...good, monthToDate: null })).toBe(false);
    expect(
      isRevenueOverview({ ...good, subscriptions: { ...good.subscriptions, tier1: {} } })
    ).toBe(false);
    expect(
      isRevenueOverview({ ...good, subscriptions: { ...good.subscriptions, current: null } })
    ).toBe(false);
    expect(isRevenueOverview({ ...good, bits: { ...good.bits, eventCount: {} } })).toBe(false);
    expect(isRevenueOverview({ ...good, stale: "yes" })).toBe(false);
    // hasSnapshot 缺欄（舊後端）由 good 涵蓋；存在時必須是布林，否則
    // 從未同步會被當成有資料顯示 0
    expect(
      isRevenueOverview({ ...good, subscriptions: { ...good.subscriptions, hasSnapshot: false } })
    ).toBe(true);
    expect(
      isRevenueOverview({ ...good, subscriptions: { ...good.subscriptions, hasSnapshot: "no" } })
    ).toBe(false);
  });

  it("channels 非陣列擋下（以前 normalize 成 [] 當成功清空清單）", () => {
    expect(isFollowedChannelsResponse({ channels: [] })).toBe(false);
  });

  it("settings tags 型別錯誤擋下（存檔可能清掉 tags）", () => {
    expect(isChannelSettings({ title: "t", tags: "a,b" })).toBe(false);
    expect(isChannelSettings({ title: 42, tags: [] })).toBe(false);
  });

  it("陣列端點元素非物件擋下", () => {
    expect(isGameStatsArray(["x"])).toBe(false);
    expect(isTopSupporterArray([null])).toBe(false);
  });

  // revenue 陣列逐筆分級。date 必填 string 是 Bits/Subs 裸
  // slice(5) 前提（數字 date 延遲 throw、重複日+缺 date 也 throw）；
  // UI 裸用數值必填，有 fallback 者存在才驗，UI 未讀者不驗。
  it("revenue bits 逐筆欄位分級", () => {
    const good = { date: "2026-03-10", totalBits: 100, estimatedRevenue: 1, eventCount: 2 };
    expect(isBitsRevenueArray([good])).toBe(true);
    expect(isBitsRevenueArray([{}])).toBe(false);
    expect(isBitsRevenueArray([{ ...good, date: 20260310 }])).toBe(false);
    expect(isBitsRevenueArray([{ ...good, date: null }])).toBe(false);
    expect(isBitsRevenueArray([{ date: good.date, eventCount: 2 }])).toBe(false);
    expect(isBitsRevenueArray([{ ...good, eventCount: "2" }])).toBe(false);
    // estimatedRevenue 元件未讀，不驗
    expect(isBitsRevenueArray([{ ...good, estimatedRevenue: "1" }])).toBe(true);
  });

  it("revenue subscriptions 逐筆欄位分級", () => {
    const good = {
      date: "2026-03-10",
      tier1Count: 1,
      tier2Count: 0,
      tier3Count: 0,
      totalSubscribers: 1,
      estimatedRevenue: 5,
    };
    expect(isSubscriptionRevenueArray([good])).toBe(true);
    expect(isSubscriptionRevenueArray([{}])).toBe(false);
    expect(isSubscriptionRevenueArray([{ ...good, date: 20260310 }])).toBe(false);
    expect(isSubscriptionRevenueArray([{ date: good.date }])).toBe(false);
    expect(isSubscriptionRevenueArray([{ ...good, estimatedRevenue: "5" }])).toBe(false);
    expect(isSubscriptionRevenueArray([{ ...good, tier1Count: "1" }])).toBe(false);
    // tier/estimatedRevenue 有 fallback，缺席放行
    expect(isSubscriptionRevenueArray([{ date: good.date, totalSubscribers: 1 }])).toBe(true);
  });

  it("top-supporters 逐筆欄位分級", () => {
    const good = { userName: "fan", totalBits: 100, eventCount: 2 };
    expect(isTopSupporterArray([good])).toBe(true);
    expect(isTopSupporterArray([{}])).toBe(false);
    expect(isTopSupporterArray([{ userName: "fan", eventCount: 2 }])).toBe(false);
    expect(isTopSupporterArray([{ ...good, userName: {} }])).toBe(false);
    expect(isTopSupporterArray([{ ...good, userName: null }])).toBe(false);
    expect(isTopSupporterArray([{ ...good, eventCount: {} }])).toBe(false);
    // userName/eventCount 缺席只顯示空，放行
    expect(isTopSupporterArray([{ totalBits: 100 }])).toBe(true);
  });
});

/**
 * 不消費回應的呼叫（void）：操作成功後守衛誤殺只會把成功顯示成
 * 失敗（同 delete-account 理由），明列豁免。鍵為檔案+URL 片段，
 * 出現次數須與掃描結果全等，新增/移除都要同步更新本清單。
 */
const EXEMPT_CALLS: Array<{ file: string; urlPart: string; reason: string }> = [
  {
    file: "dashboard-layout.ts",
    urlPart: '"/api/viewer/dashboard-layout"',
    reason: "save 不讀回應",
  },
  {
    file: "dashboard-layout.ts",
    urlPart: "`/api/viewer/dashboard-layout/${channelId}`",
    reason: "reset 不讀回應",
  },
  {
    file: "privacy.ts",
    urlPart: '"/api/viewer/pref/status"',
    reason: "PATCH 不讀回應（GET 同 URL 有守衛）",
  },
  { file: "privacy.ts", urlPart: '"/api/viewer/privacy/cancel-deletion"', reason: "不讀回應" },
  {
    file: "revenue.ts",
    urlPart: '"/api/streamer/revenue/sync"',
    reason: "不讀回應、錯誤走 HttpClientError 分流",
  },
  {
    file: "streamer.ts",
    urlPart: '"/api/streamer/settings"',
    reason: "save 不讀回應（GET 同 URL 有守衛）",
  },
  {
    file: "streamer.ts",
    urlPart: '"/api/streamer/templates"',
    reason: "create 不讀回應（GET 同 URL 有守衛）",
  },
  { file: "streamer.ts", urlPart: "`/api/streamer/templates/${id}`", reason: "delete 不讀回應" },
];

describe("ZQ 覆蓋守門：lib/api 每處 httpClient 呼叫不是有守衛就是明列豁免", () => {
  const apiDir = join(__dirname, "..");
  const files = readdirSync(apiDir).filter(
    (name) => name.endsWith(".ts") && name !== "httpClient.ts" && name !== "openapi-types.ts"
  );

  interface CallSite {
    file: string;
    chunk: string;
  }
  const calls: CallSite[] = [];
  for (const file of files) {
    const source = readFileSync(join(apiDir, file), "utf8");
    // 以呼叫點切分：httpClient< 或 httpClient( 之後到下一個呼叫點前
    const parts = source.split(/(?=httpClient[<(])/);
    for (const part of parts.slice(1)) {
      // import 行與型別提及不是呼叫點（後接 <T>( 或 ( 且含路徑字串）
      if (!/^httpClient(?:<[^>]*>)?\(/.test(part)) continue;
      calls.push({ file, chunk: part.slice(0, 600) });
    }
  }

  it("呼叫總數 40、帶 validate 32、豁免 8（分母定義見檔頭）", () => {
    expect(calls).toHaveLength(40);
    const guarded = calls.filter((call) => call.chunk.includes("validate:"));
    expect(guarded).toHaveLength(32);
  });

  it("無守衛的呼叫與豁免清單全等（檔案+URL）", () => {
    const unguarded = calls.filter((call) => !call.chunk.includes("validate:"));
    expect(unguarded).toHaveLength(EXEMPT_CALLS.length);
    for (const exempt of EXEMPT_CALLS) {
      const matches = unguarded.filter(
        (call) => call.file === exempt.file && call.chunk.includes(exempt.urlPart)
      );
      expect(matches).toHaveLength(1);
    }
  });
});

// streamer 四守衛逐筆加深 + lifetime 巢狀分級，
// 壞 payload 必須擋下（原只驗頂層會放行進圖表/快取）。
describe("ADS 守衛加深：逐筆與巢狀壞 payload", () => {
  it("summary 三數值必填、isEstimated 存在才驗", () => {
    const good = { totalStreamHours: 1, totalStreamSessions: 2, avgStreamDurationMinutes: 30 };
    expect(isStreamerSummary(good)).toBe(true);
    expect(isStreamerSummary({ ...good, isEstimated: true })).toBe(true);
    expect(isStreamerSummary({ totalStreamHours: 1 })).toBe(false);
    expect(isStreamerSummary({ ...good, totalStreamSessions: "2" })).toBe(false);
    expect(isStreamerSummary({ ...good, avgStreamDurationMinutes: null })).toBe(false);
    expect(isStreamerSummary({ ...good, isEstimated: "yes" })).toBe(false);
  });

  it("time-series/heatmap 逐筆欄位必填", () => {
    expect(
      isTimeSeriesResponse({ data: [{ date: "2026-03-01", totalHours: 1, sessionCount: 1 }] })
    ).toBe(true);
    expect(isTimeSeriesResponse({ data: [{ date: "2026-03-01", totalHours: "1" }] })).toBe(false);
    expect(isTimeSeriesResponse({ data: [{ totalHours: 1, sessionCount: 1 }] })).toBe(false);
    expect(isHeatmapResponse({ data: [{ dayOfWeek: 1, hour: 2, value: 3 }] })).toBe(true);
    expect(isHeatmapResponse({ data: [{ dayOfWeek: 1, hour: 2 }] })).toBe(false);
    expect(isHeatmapResponse({ data: [{ dayOfWeek: 1, hour: 2, value: null }] })).toBe(false);
  });

  it("subscription-trend subsTotal/subsDelta number|null 必填、缺席擋下", () => {
    const point = { date: "2026-03-01", subsTotal: null, subsDelta: 0 };
    expect(isSubscriptionTrendResponse({ data: [point] })).toBe(true);
    expect(isSubscriptionTrendResponse({ data: [{ date: "2026-03-01" }] })).toBe(false);
    expect(isSubscriptionTrendResponse({ data: [{ ...point, subsTotal: "1" }] })).toBe(false);
    expect(isSubscriptionTrendResponse({ data: [{ ...point, date: 20260301 }] })).toBe(false);
  });

  it("game-stats 逐筆 gameName/totalHours 必填", () => {
    expect(isGameStatsArray([{ gameName: "g", totalHours: 1 }])).toBe(true);
    expect(isGameStatsArray([{ gameName: "g" }])).toBe(false);
    expect(isGameStatsArray([{ totalHours: 1 }])).toBe(false);
    expect(isGameStatsArray([{ gameName: "g", totalHours: 1, percentage: "5" }])).toBe(false);
  });

  it("lifetime 巢狀必填欄壞掉擋下、存在才驗欄缺席放行", () => {
    const good = {
      lifetimeStats: {
        watchTime: { totalMinutes: 10, firstWatchedAt: null },
        messages: { totalMessages: 5, chatMessages: 4 },
        loyalty: {},
        activity: { mostActiveMonth: null, mostActiveMonthCount: 3 },
        rankings: { watchTimePercentile: 90, messagePercentile: 80 },
      },
      badges: [{ id: "b1", progress: 50 }],
      radarScores: {
        watchTime: 1,
        interaction: 2,
        loyalty: 3,
        activity: 4,
        contribution: 5,
        community: 6,
      },
    };
    expect(isLifetimeStatsResponse(good)).toBe(true);
    // 舊守衛放行的形狀
    expect(isLifetimeStatsResponse({ lifetimeStats: {} })).toBe(false);
    const badWatch = JSON.parse(JSON.stringify(good)) as typeof good;
    (badWatch.lifetimeStats.watchTime as Record<string, unknown>).totalMinutes = "10";
    expect(isLifetimeStatsResponse(badWatch)).toBe(false);
    const badBadge = JSON.parse(JSON.stringify(good)) as typeof good;
    (badBadge.badges[0] as Record<string, unknown>).progress = null;
    expect(isLifetimeStatsResponse(badBadge)).toBe(false);
    const badRadar = JSON.parse(JSON.stringify(good)) as typeof good;
    delete (badRadar.radarScores as Record<string, unknown>).community;
    expect(isLifetimeStatsResponse(badRadar)).toBe(false);
    const badMonth = JSON.parse(JSON.stringify(good)) as typeof good;
    (badMonth.lifetimeStats.activity as Record<string, unknown>).mostActiveMonth = 202603;
    expect(isLifetimeStatsResponse(badMonth)).toBe(false);
  });
});
