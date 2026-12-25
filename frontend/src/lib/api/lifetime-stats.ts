import { httpClient } from "./httpClient";
import { isRecord, optionalString } from "./response-guards";
import type { components } from "./openapi-types";

/**
 * WU（TEST-7/TYP-2 殘餘）：型別改由 openapi.yaml 產生（見 streamer.ts
 * 慣例）；巢狀五組與 radarScores 後端正常/空結構路徑全欄必回，
 * channelDisplayName 僅空結構路徑回、維持選填。
 */
type Schemas = components["schemas"];

export type Badge = Schemas["LifetimeBadge"];
export type LifetimeStatsResponse = Schemas["LifetimeStatsResponse"];

/** ZQ（TYP-4）：錨點為 lifetimeStats 巢狀物件，形狀錯誤以前在 render 時爆掉。 */
export function isLifetimeStatsResponse(data: unknown): data is LifetimeStatsResponse {
  return (
    isRecord(data) &&
    isRecord(data.lifetimeStats) &&
    optionalString(data, "channelId") &&
    optionalString(data, "channelName") &&
    optionalString(data, "channelDisplayName")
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
