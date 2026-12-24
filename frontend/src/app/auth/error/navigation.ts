import { prepareLoginRedirect } from "@/lib/api/auth";

export async function redirectToLogin() {
  // TG：同首頁，補撤銷未完成不進登入流程
  if (await prepareLoginRedirect()) {
    window.location.assign("/api/auth/login");
  }
}
