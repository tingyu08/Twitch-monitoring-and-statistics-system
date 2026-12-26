"use client";

import type { ReactNode } from "react";

import { claimAlertSlot } from "./alertSlot";

// 第 6 輪審查 ACJ：revenue 三面板（overview/subscriptions/bits）
// 自身 API 錯誤 UI 原無 role、SR 不播報。抽共用元件走 alert 槽位
// （與 boundary chunk/render 錯誤卡共用，同波只播一次）；獨立
// 元件型別讓錯誤區與 spinner/成功根 div 不沿用同一 DOM 節點，
// role 不殘留到正常內容（見 alertSlot）。overview 的 noData 空
// 狀態不走此元件、不播報。
export function RevenueErrorState({ icon, message }: { icon: ReactNode; message: string }) {
  return (
    <div ref={claimAlertSlot} className="text-center py-12 text-gray-400">
      {icon}
      <p>{message}</p>
    </div>
  );
}
