import { httpClient } from "./httpClient";
import { isRecord, isRecordArray } from "./response-guards";
import type { components } from "./openapi-types";

// React Grid Layout 項目。
// 後端只存 i/x/y/w/h/minW/maxW/minH/maxH；ABY 起路由與
// service schema 皆不宣告 static/isDraggable/isResizable，送出即剝掉。
// 型別改由 openapi.yaml 產生（見 streamer.ts 慣例）。
type Schemas = components["schemas"];

export type DashboardLayoutItem = Schemas["DashboardLayoutItem"];

export type DashboardLayout = DashboardLayoutItem[];

/** layout 必須是陣列或 null，形狀錯誤以前 data.layout 為 undefined 靜默當無佈局。 */
export function isDashboardLayoutResponse(
  data: unknown
): data is Schemas["DashboardLayoutResponse"] {
  return isRecord(data) && (data.layout === null || isRecordArray(data.layout));
}

export const getDashboardLayout = async (channelId: string): Promise<DashboardLayout | null> => {
  const data = await httpClient<Schemas["DashboardLayoutResponse"]>(
    `/api/viewer/dashboard-layout/${channelId}`,
    { validate: isDashboardLayoutResponse }
  );
  return data.layout;
};

export const saveDashboardLayout = async (
  channelId: string,
  layout: DashboardLayout
): Promise<void> => {
  await httpClient("/api/viewer/dashboard-layout", {
    method: "POST",
    body: JSON.stringify({ channelId, layout }),
  });
};

export const resetDashboardLayout = async (channelId: string): Promise<void> => {
  await httpClient(`/api/viewer/dashboard-layout/${channelId}`, {
    method: "DELETE",
  });
};
