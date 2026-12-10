import jwt from "jsonwebtoken";
import { env } from "../../config/env";

export type UserRole = "streamer" | "viewer";
export type TokenType = "access" | "refresh" | "extension";

export interface JWTPayload {
  streamerId?: string;
  viewerId?: string;
  twitchUserId: string;
  displayName: string;
  avatarUrl?: string;
  channelUrl?: string;
  consentedAt?: string | null;
  consentVersion?: number | null;
  tokenVersion?: number; // 用於 Token 失效機制
  role: UserRole;
  tokenType: TokenType;
  // Registered claims added by jsonwebtoken on sign; present on decoded tokens only.
  // Must be stripped before re-signing, otherwise jwt.sign rejects `expiresIn`.
  iat?: number;
  exp?: number;
  nbf?: number;
}

// P0 Security: Dedicated Extension JWT payload (minimal data exposure)
export interface ExtensionJWTPayload {
  viewerId: string;
  tokenVersion: number; // P1 Fix: 加入 tokenVersion 用於 Token 失效機制
  tokenType: "extension";
  iat?: number;
  exp?: number;
}

const ACCESS_EXPIRES_IN = "1h"; // Story 2.1 要求
const REFRESH_EXPIRES_IN = "7d";
// 第 1 輪審查次要項目：extension token 原本只有 1 小時，dashboard 關掉 1 小時
// 後 background 拿 401、清掉 token、追蹤就停了。改成 7 天，剛好等於
// REFRESH_EXPIRES_IN——extension token 的壽命不該超過使用者 session 的壽命。
// 撤銷機制不受影響：登出或刪帳號會讓 tokenVersion +1，middleware 驗證時會擋掉。
// 不做成 env 可覆寫，用單一常數就好。簽發與回應共用同一個秒數常數。
export const EXTENSION_TOKEN_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

export function signAccessToken(payload: Omit<JWTPayload, "tokenType">): string {
  return jwt.sign({ ...payload, tokenType: "access" as const }, env.jwtSecret, {
    expiresIn: ACCESS_EXPIRES_IN,
  });
}

export function signRefreshToken(payload: Omit<JWTPayload, "tokenType">): string {
  return jwt.sign({ ...payload, tokenType: "refresh" as const }, env.jwtSecret, {
    expiresIn: REFRESH_EXPIRES_IN,
  });
}

function verifyToken(token: string, expectedType: TokenType): JWTPayload | null {
  try {
    const decoded = jwt.verify(token, env.jwtSecret) as JWTPayload;
    if (decoded.tokenType !== expectedType) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function verifyAccessToken(token: string): JWTPayload | null {
  return verifyToken(token, "access");
}

export function verifyRefreshToken(token: string): JWTPayload | null {
  return verifyToken(token, "refresh");
}

// P0 Security: Extension-specific JWT functions
// P1 Fix: 加入 tokenVersion 參數
export function signExtensionToken(viewerId: string, tokenVersion: number): string {
  const payload: Omit<ExtensionJWTPayload, "iat" | "exp"> = {
    viewerId,
    tokenVersion,
    tokenType: "extension",
  };
  return jwt.sign(payload, env.jwtSecret, {
    expiresIn: EXTENSION_TOKEN_EXPIRES_IN_SECONDS,
  });
}

export function verifyExtensionToken(token: string): ExtensionJWTPayload | null {
  try {
    const decoded = jwt.verify(token, env.jwtSecret) as ExtensionJWTPayload;
    if (decoded.tokenType !== "extension") return null;
    return decoded;
  } catch {
    return null;
  }
}
