import { httpClient } from "./httpClient";

// React Grid Layout 項目（第 6 輪審查 VJ / TYP-3：不再用 any[]，
// 後端 dashboard-layout 存的就是這個形狀）
export interface DashboardLayoutItem {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  maxW?: number;
  minH?: number;
  maxH?: number;
  static?: boolean;
  isDraggable?: boolean;
  isResizable?: boolean;
}

export type DashboardLayout = DashboardLayoutItem[];

export const getDashboardLayout = async (channelId: string): Promise<DashboardLayout | null> => {
  const data = await httpClient<{ layout: DashboardLayout }>(
    `/api/viewer/dashboard-layout/${channelId}`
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
