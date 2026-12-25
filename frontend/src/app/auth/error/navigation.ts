import { startLoginRedirect } from "@/lib/api/auth";

// XD：回傳是否已導向；false（補撤銷未完成）時呼叫端要提示，不可無反應。
export async function redirectToLogin(): Promise<boolean> {
  return startLoginRedirect();
}
