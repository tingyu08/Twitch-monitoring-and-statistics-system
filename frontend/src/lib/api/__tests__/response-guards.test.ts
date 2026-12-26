/**
 * 第 6 輪審查 ZQ（TYP-4 擴大）：回應守衛單元測試 + 覆蓋守門。
 *
 * rescore-1 #67「validate 約 6/41」指 lib/api 的 httpClient 呼叫
 * 只有 6 處帶 validate 守衛（WJ auth/隱私先行）。本批補齊全部
 * 消費回應的呼叫（33/41）；其餘 8 處不消費回應（void），守衛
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
  isViewerChannelStatsResponse,
  isViewerConsentResponse,
} from "../viewer";

describe("ZQ 回應守衛：形狀全錯擋下、子集 mock 放行", () => {
  it.each([
    ["summary", isStreamerSummary, { range: "30d", totalStreamHours: 0 }],
    ["time-series", isTimeSeriesResponse, { range: "30d", data: [] }],
    ["heatmap", isHeatmapResponse, { range: "30d", data: [] }],
    [
      "subscription-trend",
      isSubscriptionTrendResponse,
      { range: "30d", data: [], hasExactData: false },
    ],
    ["game-stats", isGameStatsArray, []],
    ["videos", isVideoResponse, { data: [], total: 0 }],
    ["clips", isClipResponse, { data: [] }],
    ["settings", isChannelSettings, { title: "t", tags: ["a"] }],
    ["games/search", isGameSearchResultArray, [{ id: "1", name: "g" }]],
    ["templates", isStreamTemplateArray, [{ id: "1", templateName: "t", tags: [] }]],
    [
      "revenue overview",
      isRevenueOverview,
      { subscriptions: {}, bits: {}, totalEstimatedRevenue: 0 },
    ],
    ["revenue subscriptions", isSubscriptionRevenueArray, []],
    ["revenue bits", isBitsRevenueArray, []],
    ["top-supporters", isTopSupporterArray, []],
    ["dashboard-layout", isDashboardLayoutResponse, { layout: null }],
    ["lifetime-stats", isLifetimeStatsResponse, { lifetimeStats: {} }],
    ["channels", isFollowedChannelsResponse, []],
    ["consent", isViewerConsentResponse, { viewerId: "v", consentedAt: "2026-01-01" }],
    ["channel stats", isViewerChannelStatsResponse, { dailyStats: [] }],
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

  // ACK：dailyBreakdown 非物件陣列擋下（放行會讓 recharts 尺寸
  // 到達後延遲 throw、輪詢每輪錯誤卡重播）；缺席仍放行（子集）。
  it("channel-detail dailyBreakdown 非物件陣列擋下", () => {
    const base = { channelStats: { dailyStats: [] } };
    expect(isChannelDetailResponse({ ...base, messageStats: {} })).toBe(true);
    expect(isChannelDetailResponse({ ...base, messageStats: { dailyBreakdown: [] } })).toBe(true);
    expect(isChannelDetailResponse({ ...base, messageStats: { dailyBreakdown: {} } })).toBe(false);
    expect(isChannelDetailResponse({ ...base, messageStats: { dailyBreakdown: "abc" } })).toBe(
      false
    );
    expect(isChannelDetailResponse({ ...base, messageStats: { dailyBreakdown: [null] } })).toBe(
      false
    );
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

  // ACO：revenue 陣列逐筆分級。date 必填 string 是 Bits/Subs 裸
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
 * 失敗（同 WJ delete-account 理由），明列豁免。鍵為檔案+URL 片段，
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

  it("呼叫總數 41、帶 validate 33、豁免 8（分母定義見檔頭）", () => {
    expect(calls).toHaveLength(41);
    const guarded = calls.filter((call) => call.chunk.includes("validate:"));
    expect(guarded).toHaveLength(33);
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
