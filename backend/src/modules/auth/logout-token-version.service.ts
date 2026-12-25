/**
 * Logout Token Version Service（AAI / ARC-1 最後一處）
 * checkLogoutTokenVersion 自 auth.middleware 移出，HTTP 層不再直查
 * db/prisma。只供 resolveLogoutUser 登出解析用，不取代 requireAuth
 * 的 getViewerTokenVersion。
 *
 * 刻意直查 DB、不走 getViewerTokenVersion 的 60 秒本機快取：在 A
 * 實例登出再登入拿到新版 tokenVersion 後，B 實例本機快取仍是舊版；
 * 60 秒內在 B 登出若走快取，access 與 refresh 都會被判不符回 401，
 * 前端 proxy 把 401 當先前已撤銷回 200 清 cookie，新 session 其實
 * 沒撤銷，變假登出。（舊 token 重放 bump 掉新 session 已由
 * logout.service 的版本條件 updateMany 擋下、count=0 不遞增，不是
 * 直查的理由。）登出很少發生，DB 成本可忽略。
 *
 * DB 錯誤與逾時一律 throw，呼叫端不可把 throw 轉成 false——false
 * 落到 401 同樣會被 proxy 當已撤銷，假登出。
 */

import { prisma } from "../../db/prisma";
import { API_TIMEOUT_MS, withTimeout } from "../../utils/timeout.utils";

export async function checkLogoutTokenVersion(
  viewerId: string,
  tokenVersion: number | undefined
): Promise<boolean> {
  if (tokenVersion === undefined) return false;
  // AAA：有界逾時，但刻意用 LONG 不用 SHORT——前端 logout proxy
  // 4 秒就 abort，後端原本會在 DB 慢 5–30 秒時仍跑完並補上撤銷
  // （交易帶版本條件、晚到也安全）；SHORT 會丟掉這次撤銷，只能靠
  // 同瀏覽器 logout_pending 重試。LONG 防永久掛住，也符合
  // pool-config「唯讀 30 秒大於 lock_timeout 20 秒」設計。
  // 逾時 throw 維持 resolveLogoutUser 既有 500、不 fallthrough 試
  // refresh、更不可回 false：false 落到 401，proxy 把 401 當先前
  // 已撤銷回 200 清 cookie，使用者看到登出成功但什麼都沒撤銷。
  const viewer = await withTimeout(
    prisma.viewer.findUnique({
      where: { id: viewerId },
      select: { tokenVersion: true },
    }),
    API_TIMEOUT_MS.LONG,
    "checkLogoutTokenVersion timed out"
  );
  if (!viewer) return false;
  return viewer.tokenVersion === tokenVersion;
}
