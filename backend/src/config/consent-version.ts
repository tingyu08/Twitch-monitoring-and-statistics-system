import { readEnv } from "./env-schema";

/**
 * 明確同意的現行版本。舊版同意是登入時自動寫入、使用者未主動
 * 表態，升版後一律視為尚未明確同意：橫幅重新出現、收集閘門
 * 停收，直到接受全部、自訂確認或同意頁主動同意才寫入本版本。
 * 放 config 層供 utils 的資格檢查共用，避免下層 import services。
 */
export const CURRENT_CONSENT_VERSION = 2;

/**
 * 收集/橫幅的同意門檻依模式：explicit 要求現行明確同意版本；
 * login（緊急回滾）接受舊版登入同意，切回 explicit 時舊版
 * 自動失效，不會把回滾期間的補寫誤認成明確同意。
 */
export function consentVersionThreshold(): number {
  return readEnv("CONSENT_MODE") === "login" ? 1 : CURRENT_CONSENT_VERSION;
}

export function hasValidConsent(
  consentedAt: Date | string | null | undefined,
  consentVersion: number | null | undefined
): boolean {
  return !!consentedAt && (consentVersion ?? 1) >= consentVersionThreshold();
}
