import jwt from "jsonwebtoken";
import { env } from "../config/env";

export type UserRole = "streamer" | "viewer";
export type TokenType = "access" | "refresh" | "extension" | "socket";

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
  // 第 6 輪審查 WF（SEC-2）：僅 refresh token 帶。fid = refresh_token_families.id，
  // gen = 代次（每次換發 +1，等同 jti 的唯一性；簽章保護不可偽造）。
  // access token 不帶，避免把 family 資訊擴散到每個請求。
  fid?: string;
  gen?: number;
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

export function signAccessToken(payload: Omit<JWTPayload, "tokenType" | "fid" | "gen">): string {
  // 防禦性剝除：呼叫端若把 refresh payload 原樣傳入，fid/gen 不可進 access。
  const { fid: _fid, gen: _gen, ...rest } = payload as JWTPayload;
  return jwt.sign({ ...rest, tokenType: "access" as const }, env.jwtSecret, {
    expiresIn: ACCESS_EXPIRES_IN,
  });
}

export function signRefreshToken(
  payload: Omit<JWTPayload, "tokenType" | "fid" | "gen"> & { fid: string; gen: number }
): string {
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

/**
 * 第 5 輪審查 AN：限流 key 專用。簽章有效但已過期的 token 仍用 viewer
 * session 當 key，避免過期使用者掉進 Vercel 共用 egress IP bucket 拿到
 * 429 而非 401、refresh 永遠不觸發。過期超過 7 天不接受，避免拿一堆
 * 舊 token 換獨立 bucket 繞過 IP 限制。不可用於授權判斷。
 */
export function verifyTokenForRateLimitKey(
  token: string,
  expectedType: "access" | "refresh"
): JWTPayload | null {
  try {
    const decoded = jwt.verify(token, env.jwtSecret, {
      ignoreExpiration: true,
    }) as JWTPayload;
    if (decoded.tokenType !== expectedType) return null;
    if (decoded.exp && Date.now() / 1000 - decoded.exp > 7 * 24 * 60 * 60) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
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

// 第 2 輪審查 H1：WebSocket 專用短效 token。前端 socket 直接連後端、
// HttpOnly cookie 到不了 handshake，所以用 token auth；效期只有 60 秒，
// 因為每次（重）連線都會重新取一個新的，靜態 token 放著不用也會過期。
export interface SocketJWTPayload {
  viewerId: string;
  tokenVersion: number; // P1 Fix: 加入 tokenVersion 用於 Token 失效機制
  tokenType: "socket";
  iat?: number;
  exp?: number;
}

export const SOCKET_TOKEN_EXPIRES_IN_SECONDS = 60;

export function signSocketToken(viewerId: string, tokenVersion: number): string {
  const payload: Omit<SocketJWTPayload, "iat" | "exp"> = {
    viewerId,
    tokenVersion,
    tokenType: "socket",
  };
  return jwt.sign(payload, env.jwtSecret, {
    expiresIn: SOCKET_TOKEN_EXPIRES_IN_SECONDS,
  });
}

export function verifySocketToken(token: string): SocketJWTPayload | null {
  try {
    const decoded = jwt.verify(token, env.jwtSecret) as SocketJWTPayload;
    if (decoded.tokenType !== "socket") return null;
    return decoded;
  } catch {
    return null;
  }
}
