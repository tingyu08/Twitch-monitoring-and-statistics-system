import axios from "axios";
import { z } from "zod";
import { env } from "../config/env";
import { readEnv } from "../config/env-schema";
import { RefreshTokenInvalidError } from "./errors";
import { TimeoutError } from "./timeout.utils";
import { logger } from "./logger";
import { omitUndefined } from "./omit-undefined";

const OAUTH_REQUEST_TIMEOUT_MS = readEnv("TWITCH_OAUTH_TIMEOUT_MS");
const OAUTH_MAX_ATTEMPTS = Math.max(readEnv("TWITCH_OAUTH_MAX_ATTEMPTS"), 1);
const OAUTH_RETRY_BASE_DELAY_MS = readEnv("TWITCH_OAUTH_RETRY_BASE_DELAY_MS");

function isRetryableOAuthError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) {
    return false;
  }

  const status = error.response?.status;
  if (status === 429 || (status !== undefined && status >= 500)) {
    return true;
  }

  const code = error.code || "";
  // ECONNREFUSED 發生在 connect 階段、保證未送達，補進可重試清單
  if (
    ["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND"].includes(
      code
    )
  ) {
    return true;
  }

  // 不再以 message 文案判斷——axios 逾時 code=ECONNABORTED、
  // socket hang up code=ECONNRESET，皆已在上方 code 清單。
  return false;
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 授權碼只能用一次。交換只在請求確定沒送出時重試
 * （DNS/連線拒絕）；逾時、ECONNRESET、5xx 可能已被 Twitch 處理，
 * 重試只會拿到 Invalid authorization code 並誤判 INVALID_GRANT。
 */
function isPreSendOAuthError(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response) return false;
  return ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(error.code || "");
}

/**
 * 歧義錯誤＝Twitch 可能已處理請求（並輪替 refresh
 * token）但回應遺失：5xx，或無 response 且非送出前錯誤（逾時、
 * ECONNRESET 等）。429 是明確被拒、送出前錯誤保證未送達，兩者
 * 都不歧義。refresh 重試保留（沿用/未處理/輪替有寬限期時當場
 * 救回；不重試救不回已輪替遺失的 pair、只白白失敗一次），但
 * 歧義嘗試之後重試拿到的 400/401 不是 refresh 失效的證據——
 * 可能是自己第一次請求輪替掉的，世代守衛也擋不住（列上
 * 仍是舊值、新 pair 從未落庫）。該情況降為暫時失敗不標 INVALID，
 * 下個週期單純 400 才收斂標記。
 */
function isAmbiguousOAuthError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  if (error.response) return error.response.status >= 500;
  return !isPreSendOAuthError(error);
}

function describeOAuthError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    if (error.response) return `status=${error.response.status}`;
    return `code=${error.code || "unknown"}`;
  }
  return "unknown";
}

async function withOAuthRetry<T>(
  operation: (timeoutMs: number) => Promise<T>,
  retryable: (error: unknown) => boolean = isRetryableOAuthError,
  // 登入路徑總 deadline（epoch ms）。token 交換 +
  // userinfo 共用同一預算，避免最壞 20 + 61 秒超過前端 75 秒交換逾時、
  // 使用者看到逾時但後端還在跑。refresh 路徑不傳（背景作業無前端等待）。
  deadlineAt?: number
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= OAUTH_MAX_ATTEMPTS; attempt += 1) {
    // 每 attempt 的 timeout 取設定值與 deadline 剩餘的較小者；設定 0
    // （axios 不限時）時以剩餘為準，否則 deadline 形同虛設。剩餘 <= 0
    // 不再發請求、重拋上一個錯誤（保留 controller 的 504 映射）。
    let timeoutMs = OAUTH_REQUEST_TIMEOUT_MS;
    if (deadlineAt !== undefined) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        if (lastError !== undefined) throw lastError;
        throw new TimeoutError("Twitch OAuth login deadline exceeded", 0);
      }
      timeoutMs = timeoutMs > 0 ? Math.min(timeoutMs, remainingMs) : remainingMs;
    }
    try {
      return await operation(timeoutMs);
    } catch (error) {
      lastError = error;

      if (!retryable(error) || attempt >= OAUTH_MAX_ATTEMPTS) {
        throw error;
      }

      // 退避等待也計入 deadline：等完沒剩餘就不再重試
      const delayMs = Math.min(OAUTH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), 3000);
      if (deadlineAt !== undefined && deadlineAt - Date.now() <= delayMs) {
        throw error;
      }
      await wait(delayMs);
    }
  }

  /* istanbul ignore next - defensive fallback; loop exits via return/throw above */
  throw lastError;
}

export interface TwitchUser {
  id: string;
  display_name: string;
  login?: string;
  // 不再請求 user:read:email，Twitch 不會回 email 欄位。
  profile_image_url?: string;
}

// Twitch 回應以 zod 驗證邊界，不以 axios 的 any 直接
// 流入呼叫端。改以 zod 驗證邊界，但刻意寬鬆：token 回應只強制
// access_token（缺它回應根本不可用）；refresh_token/expires_in/scope
// 缺失或型別異常一律降為 undefined，不 throw——交換路徑在撤銷 try 之外，
// parse throw 會讓剛核發的 token 無人撤銷；refresh 路徑 throw 會被當
// 暫時失敗，Twitch 若已輪替新 pair 就遺失。下游 token-persistence 本就
// 容忍缺 refresh（不覆寫）與缺 expires（寫 null）。
const twitchTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z
    .string()
    .nullish()
    .catch(undefined)
    .transform((value) => value ?? undefined),
  expires_in: z
    .number()
    .nullish()
    .catch(undefined)
    .transform((value) => value ?? undefined),
  // Twitch 回應實際有 scope 欄位（授權成功的 scope 清單）；舊型別沒宣告，
  // auth.service 只能手寫清單存 DB，容易漂移。
  scope: z
    .array(z.string())
    .nullish()
    .catch(undefined)
    .transform((value) => value ?? undefined),
});

export type TwitchTokenResponse = z.infer<typeof twitchTokenResponseSchema>;

const twitchUserResponseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      display_name: z.string(),
      login: z
        .string()
        .nullish()
        .catch(undefined)
        .transform((value) => value ?? undefined),
      profile_image_url: z
        .string()
        .nullish()
        .catch(undefined)
        .transform((value) => value ?? undefined),
    })
  ),
});

// 登入 scope 依用途拆三組、依 mode 請求（定案見
// docs/technical/pending-decisions.md）：預設 viewer 只給
// user:read:follows（追蹤同步）；mode=streamer 加實況主三項
// （channel:read:subscriptions 收益、channel:manage:broadcast
// 快速操作中心、bits:read 為 EventSub channel.cheer 前提）；
// mode=bot 再加 chat:read，僅供聊天 bot 帳號授權。ChatClient 以
// readOnly 連線、從不發訊息，只需 chat:read，不請求 chat:edit。
// 不請求未使用 scope（analytics、user:read:subscriptions、
// blocked_users、whispers、user:read:email——email 從未使用，
// /helix/users 不需該 scope 也回 id/login/display_name/頭像）。
// 前端 frontend/src/lib/auth/twitch-scopes.ts 要同步。
export const TWITCH_STREAMER_SCOPES = [
  "channel:read:subscriptions",
  "channel:manage:broadcast", // 編輯標題/分類/標籤
  "bits:read", // 讀取 Bits 贊助（EventSub channel.cheer 前提）
];
export const TWITCH_BOT_SCOPES = [
  // bot 帳號連 IRC 用（readOnly，只讀不發）
  "chat:read",
];
export const TWITCH_VIEWER_SCOPES = [
  "user:read:follows", // 追蹤同步
];
/** 全部 scope 全集：extraScopes 漂移偵測與舊 token 比對用，非登入預設。 */
export const TWITCH_LOGIN_SCOPES = [
  ...TWITCH_STREAMER_SCOPES,
  ...TWITCH_BOT_SCOPES,
  ...TWITCH_VIEWER_SCOPES,
];

export type TwitchLoginMode = "viewer" | "streamer" | "bot";

/** 未知 mode 一律退預設 viewer（最小權限），不報錯擋登入。 */
export function parseTwitchLoginMode(value: unknown): TwitchLoginMode {
  return value === "streamer" || value === "bot" ? value : "viewer";
}

export function twitchScopesForMode(mode: TwitchLoginMode): string[] {
  if (mode === "bot") {
    return [...TWITCH_VIEWER_SCOPES, ...TWITCH_STREAMER_SCOPES, ...TWITCH_BOT_SCOPES];
  }
  if (mode === "streamer") {
    return [...TWITCH_VIEWER_SCOPES, ...TWITCH_STREAMER_SCOPES];
  }
  return [...TWITCH_VIEWER_SCOPES];
}

/** DB 存的 scopes JSON 解析；壞掉回 null（未知，不可當成空授權）。 */
export function parseStoredScopes(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 登入不降級判定：新授權 scope 是舊 token 的真子集時保留舊 token，
 * 避免實況主用預設觀眾登入就靜默失去收益/設定權限（登入原本會刪
 * 舊列並撤銷）。例外：舊 token 含 chat:edit 是拆分前舊列，允許
 * 縮減清掉它；但釘選的 bot 帳號新授權缺 chat:read 時保留舊
 * token，否則聊天監聽會斷。舊 scopes 無法解析時不保留（照常換新）。
 * 本函式只判 scope；舊 token 確定已死或 refresh 解不開時由呼叫端
 * 另外推翻保留（見 auth.service 的交易內判定與存活探測）。
 */
export function shouldKeepExistingToken(options: {
  existingScopes: string[] | null;
  newScopes: string[];
  isPinnedBot: boolean;
}): boolean {
  const { existingScopes, newScopes, isPinnedBot } = options;
  if (!existingScopes || existingScopes.length === 0) return false;
  if (isPinnedBot && existingScopes.includes("chat:read") && !newScopes.includes("chat:read")) {
    return true;
  }
  if (existingScopes.includes("chat:edit")) return false;
  const isStrictSuperset =
    existingScopes.length > newScopes.length &&
    newScopes.every((scope) => existingScopes.includes(scope));
  return isStrictSuperset;
}

export type TwitchAccessTokenValidation =
  | { outcome: "valid"; userId: string | null; scopes: string[] | null }
  | { outcome: "invalid" }
  | { outcome: "transient" };

// validate 回應只取判讀需要的欄位，形狀異常降為 null 不拋錯：
// 200 本身已證明 token 活著，欄位缺失不該把有效 token 判死。
const twitchValidateResponseSchema = z.object({
  client_id: z
    .string()
    .nullish()
    .catch(undefined)
    .transform((value) => value ?? undefined),
  user_id: z
    .string()
    .nullish()
    .catch(undefined)
    .transform((value) => value ?? undefined),
  scopes: z
    .array(z.string())
    .nullish()
    .catch(undefined)
    .transform((value) => value ?? undefined),
});

export class TwitchOAuthClient {
  private readonly clientId = env.twitchClientId;
  private readonly clientSecret = env.twitchClientSecret;
  private readonly redirectUri = env.twitchRedirectUri;
  private readonly tokenUrl = "https://id.twitch.tv/oauth2/token";
  private readonly userInfoUrl = "https://api.twitch.tv/helix/users";
  private readonly validateUrl = "https://id.twitch.tv/oauth2/validate";

  /**
   * 生成 Twitch 授權 URL
   * @param state 防止 CSRF 的隨機字串
   */
  public getOAuthUrl(state: string, options?: { redirectUri?: string; scopes?: string[] }): string {
    const scopes = options?.scopes ?? twitchScopesForMode("viewer");

    const url = new URL("https://id.twitch.tv/oauth2/authorize");
    url.searchParams.append("client_id", this.clientId);
    url.searchParams.append("redirect_uri", options?.redirectUri ?? this.redirectUri);
    url.searchParams.append("response_type", "code");
    url.searchParams.append("scope", scopes.join(" "));
    url.searchParams.append("state", state);

    return url.toString();
  }

  public async getAccessToken(
    code: string,
    options?: { redirectUri?: string; deadlineAt?: number }
  ): Promise<TwitchTokenResponse> {
    const response = await withOAuthRetry(
      (timeoutMs) =>
        // secret 改放 form body，不進 URL query（URL 會被
        // proxy/access log 與錯誤物件的 config.url 記錄）。Twitch token
        // 端點官方形狀即 application/x-www-form-urlencoded POST body。
        axios.post(
          this.tokenUrl,
          new URLSearchParams({
            client_id: this.clientId,
            client_secret: this.clientSecret,
            code,
            grant_type: "authorization_code",
            redirect_uri: options?.redirectUri ?? this.redirectUri,
          }),
          {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            timeout: timeoutMs,
          }
        ),
      isPreSendOAuthError,
      options?.deadlineAt
    );
    return twitchTokenResponseSchema.parse(response.data);
  }

  public async getUserInfo(
    accessToken: string,
    options?: { deadlineAt?: number }
  ): Promise<TwitchUser> {
    const response = await withOAuthRetry(
      (timeoutMs) =>
        axios.get(this.userInfoUrl, {
          headers: {
            "Client-Id": this.clientId,
            Authorization: `Bearer ${accessToken}`,
          },
          timeout: timeoutMs,
        }),
      isRetryableOAuthError,
      options?.deadlineAt
    );
    const parsed = twitchUserResponseSchema.parse(response.data);
    const user = parsed.data[0];
    if (!user) {
      // 空 data 明確 throw：回 undefined 會讓呼叫端下一行 TypeError；
      // throw 走呼叫端 catch（撤 access、回 500）。
      throw new Error("Twitch user info response contained no user");
    }
    return omitUndefined<TwitchUser>(user);
  }

  /**
   * 向 Twitch 確認 access token 是否還活著，不旋轉 token。
   * 200 且 client_id 相符（回應有帶時）為 valid，並帶回實際
   * user_id 與 scopes 供呼叫端核對身分與授權範圍；401 或
   * client_id 不符為 invalid；429、5xx、網路錯誤與逾時為
   * transient（無法判定，不可當成已失效）。不重試，逾時由
   * 呼叫端以 timeoutMs 計入自己的總預算。錯誤不帶 token
   * 內容進 log。
   */
  public async validateAccessToken(
    accessToken: string,
    timeoutMs: number
  ): Promise<TwitchAccessTokenValidation> {
    try {
      const response = await axios.get(this.validateUrl, {
        headers: { Authorization: `OAuth ${accessToken}` },
        validateStatus: (status) => status < 500,
        timeout: timeoutMs,
      });
      if (response.status === 200) {
        const parsed = twitchValidateResponseSchema.safeParse(response.data);
        const data = parsed.success
          ? parsed.data
          : { client_id: undefined, user_id: undefined, scopes: undefined };
        if (data.client_id !== undefined && data.client_id !== this.clientId) {
          return { outcome: "invalid" };
        }
        return {
          outcome: "valid",
          userId: data.user_id ?? null,
          scopes: data.scopes ?? null,
        };
      }
      if (response.status === 401) {
        return { outcome: "invalid" };
      }
      return { outcome: "transient" };
    } catch {
      return { outcome: "transient" };
    }
  }

  /**
   * 使用 Refresh Token 刷新 Access Token
   * @param refreshToken 有效的 refresh token
   * @returns 新的 access token 和 refresh token
   */
  public async refreshAccessToken(refreshToken: string): Promise<TwitchTokenResponse> {
    // 記首次歧義嘗試（見 isAmbiguousOAuthError）。用物件而非
    // let，closure 內賦值才不會被 TS 窄化成 null。
    const state: { ambiguous: string | null } = { ambiguous: null };
    try {
      const response = await withOAuthRetry(async () => {
        try {
          // 同 getAccessToken，secret/refresh_token 走 form body。
          return await axios.post(
            this.tokenUrl,
            new URLSearchParams({
              client_id: this.clientId,
              client_secret: this.clientSecret,
              grant_type: "refresh_token",
              refresh_token: refreshToken,
            }),
            {
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              timeout: OAUTH_REQUEST_TIMEOUT_MS,
            }
          );
        } catch (error: unknown) {
          if (state.ambiguous === null && isAmbiguousOAuthError(error)) {
            state.ambiguous = describeOAuthError(error);
          }
          throw error;
        }
      });
      return twitchTokenResponseSchema.parse(response.data);
    } catch (error: unknown) {
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        if (status === 400 || status === 401) {
          if (state.ambiguous !== null) {
            // 歧義嘗試後的 400/401 不當失效證據（可能是自己
            // 第一次請求已輪替），降為暫時失敗；warn 只帶 status/
            // code，也是日後確認輪替行為的旁證，不帶 token。
            logger.warn(
              "Twitch OAuth",
              `refresh 歧義嘗試後收到 ${status}，不當失效證據（首次歧義錯誤：${state.ambiguous}）`
            );
            throw new Error("Failed to refresh access token");
          }
          throw new RefreshTokenInvalidError();
        }
      }
      throw new Error("Failed to refresh access token");
    }
  }
}

// 單例供方法形式使用
const clientInstance = new TwitchOAuthClient();

export async function exchangeCodeForToken(
  code: string,
  options?: { redirectUri?: string; deadlineAt?: number }
): Promise<TwitchTokenResponse> {
  return clientInstance.getAccessToken(code, options);
}

export async function fetchTwitchUser(
  accessToken: string,
  options?: { deadlineAt?: number }
): Promise<TwitchUser> {
  return clientInstance.getUserInfo(accessToken, options);
}

export async function validateTwitchAccessToken(
  accessToken: string,
  timeoutMs: number
): Promise<TwitchAccessTokenValidation> {
  return clientInstance.validateAccessToken(accessToken, timeoutMs);
}
