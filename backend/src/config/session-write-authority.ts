import { readEnv } from "./env-schema";

export const SESSION_WRITE_AUTHORITIES = ["shared", "job", "eventsub"] as const;

export type SessionWriteAuthority = (typeof SESSION_WRITE_AUTHORITIES)[number];

export function getSessionWriteAuthority(): SessionWriteAuthority {
  // WM：只轉小寫、打錯字寬鬆退 job（env-schema），每次呼叫讀的時機不變。
  return readEnv("SESSION_WRITE_AUTHORITY");
}
