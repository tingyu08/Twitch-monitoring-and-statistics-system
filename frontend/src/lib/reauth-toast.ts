import { startLoginRedirect } from "@/lib/api/auth";

/**
 * Twitch 授權失效的 toast 選項：直接附重新授權按鈕。已登入者開首頁會被
 * 導回儀表板，只寫「請重新授權」等於要先登出才找得到入口。停留 10 秒，
 * 預設約 4 秒來不及讀完再按。
 */
export function reauthToastOptions(label: string) {
  return {
    action: { label, onClick: () => void startLoginRedirect("streamer") },
    duration: 10_000,
  };
}
