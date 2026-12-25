import { httpClient } from "./httpClient";

// React Grid Layout 項目（第 6 輪審查 VJ / TYP-3：不再用 any[]）。
// WE/TYP-2：後端 layoutItemSchema（dashboard-layout.service.ts）只存
// i/x/y/w/h/minW/maxW/minH/maxH，static/isDraggable/isResizable 送出
// 會被 zod 剝掉，先前型別與註解宣稱存的就是這形狀是漂移，已移除三欄。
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
}

export type DashboardLayout = DashboardLayoutItem[];

export const getDashboardLayout = async (channelId: string): Promise<DashboardLayout | null> => {
  const data = await httpClient<{ layout: DashboardLayout | null }>(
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
