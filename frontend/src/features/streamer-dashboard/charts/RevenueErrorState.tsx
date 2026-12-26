"use client";

import type { ReactNode } from "react";

import { claimAlertSlot } from "@/lib/alertSlot";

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

// ACN：有資料時背景重抓失敗續顯舊資料（對齊 summary UQ 原則），
// 以 role="status" polite 提示而非 alert（資料還在、非 assertive
// 事件；三面板分頁互斥只有一個掛載，不需槽位）。容器常駐、文字
// 後填，播報才可靠；呼叫端在重抓期間傳 null 清空文字，連續兩次
// 失敗才會再播。message 為 null 時 sr-only 不佔版面。
export function RevenueRefreshNotice({
  message,
  className = "",
}: {
  message: string | null;
  className?: string;
}) {
  return (
    <p role="status" className={message ? `text-xs text-amber-400 ${className}` : "sr-only"}>
      {message}
    </p>
  );
}
