import { httpClient } from "./httpClient";
import {
  arrayField,
  isRecord,
  optionalNullableString,
  optionalNumber,
  optionalString,
} from "./response-guards";
import type { components } from "./openapi-types";

/**
 * 型別改由 openapi.yaml 產生（見 streamer.ts
 * 慣例）；巢狀五組、radarScores 與 channelDisplayName 後端正常/
 * 空結構路徑全欄必回。守衛仍容許 channelDisplayName 缺席：前後端
 * 分開部署，舊後端的正常路徑不回此欄，畫面會退回 channelName。
 */
type Schemas = components["schemas"];

export type Badge = Schemas["LifetimeBadge"];
export type LifetimeStatsResponse = Schemas["LifetimeStatsResponse"];

/**
 * 守衛加深（原只驗 lifetimeStats 是物件，
 * 巢狀欄位壞掉在 FootprintDashboard render 才爆）。分級：
 * 卡片裸讀會印 NaN/undefined 者必填；缺席只印空白或 "-" 者存在才驗
 * （loyalty 三欄、avgSessionMinutes、firstWatchedAt/mostActiveMonth
 * 可 null）；UI 未讀不驗（channelId 用網址參數、badge name/category、
 * messages 其餘欄、activity.activeDays*）。按組拆函式避複雜度上限。
 */
function isWatchTimeGroup(stats: Record<string, unknown>): boolean {
  const watchTime = stats.watchTime;
  return (
    isRecord(watchTime) &&
    typeof watchTime.totalMinutes === "number" &&
    optionalNumber(watchTime, "totalHours") &&
    optionalNumber(watchTime, "avgSessionMinutes") &&
    optionalNullableString(watchTime, "firstWatchedAt") &&
    optionalNullableString(watchTime, "lastWatchedAt")
  );
}

function isMessagesGroup(stats: Record<string, unknown>): boolean {
  const messages = stats.messages;
  return (
    isRecord(messages) &&
    typeof messages.totalMessages === "number" &&
    typeof messages.chatMessages === "number" &&
    optionalNumber(messages, "subscriptions") &&
    optionalNumber(messages, "cheers") &&
    optionalNumber(messages, "totalBits")
  );
}

function isLoyaltyGroup(stats: Record<string, unknown>): boolean {
  const loyalty = stats.loyalty;
  return (
    isRecord(loyalty) &&
    optionalNumber(loyalty, "trackingDays") &&
    optionalNumber(loyalty, "longestStreakDays") &&
    optionalNumber(loyalty, "currentStreakDays")
  );
}

function isActivityGroup(stats: Record<string, unknown>): boolean {
  const activity = stats.activity;
  return (
    isRecord(activity) &&
    typeof activity.mostActiveMonthCount === "number" &&
    optionalNullableString(activity, "mostActiveMonth") &&
    optionalNumber(activity, "activeDaysLast30") &&
    optionalNumber(activity, "activeDaysLast90")
  );
}

function isRankingsGroup(stats: Record<string, unknown>): boolean {
  const rankings = stats.rankings;
  return (
    isRecord(rankings) &&
    typeof rankings.watchTimePercentile === "number" &&
    typeof rankings.messagePercentile === "number"
  );
}

function isBadgeItem(item: Record<string, unknown>): boolean {
  // BadgeDisplay 裸讀 id（key/文案）與 progress（Math.floor/寬度）；
  // unlockedAt 缺席視同未解鎖，存在才驗。name/category UI 未讀不驗
  //（e2e mock 的 category 甚至在列舉外）。
  return (
    typeof item.id === "string" &&
    typeof item.progress === "number" &&
    optionalString(item, "unlockedAt")
  );
}

function isRadarScores(data: Record<string, unknown>): boolean {
  const radar = data.radarScores;
  return (
    isRecord(radar) &&
    typeof radar.watchTime === "number" &&
    typeof radar.interaction === "number" &&
    typeof radar.loyalty === "number" &&
    typeof radar.activity === "number" &&
    typeof radar.contribution === "number" &&
    typeof radar.community === "number"
  );
}

export function isLifetimeStatsResponse(data: unknown): data is LifetimeStatsResponse {
  if (!isRecord(data) || !isRecord(data.lifetimeStats)) return false;
  const stats = data.lifetimeStats;
  return (
    optionalString(data, "channelName") &&
    optionalString(data, "channelDisplayName") &&
    isWatchTimeGroup(stats) &&
    isMessagesGroup(stats) &&
    isLoyaltyGroup(stats) &&
    isActivityGroup(stats) &&
    isRankingsGroup(stats) &&
    arrayField(data, "badges", true) &&
    (data.badges as Record<string, unknown>[]).every(isBadgeItem) &&
    isRadarScores(data)
  );
}

export const getLifetimeStats = async (
  viewerId: string,
  channelId: string
): Promise<LifetimeStatsResponse> => {
  const data = await httpClient<LifetimeStatsResponse>(
    `/api/viewer/${viewerId}/channels/${channelId}/lifetime-stats`,
    { validate: isLifetimeStatsResponse }
  );
  return data;
};
