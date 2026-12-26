import axios from "axios";
import { env } from "../config/env";
import { readEnv } from "../config/env-schema";
import { TimeoutError } from "./timeout.utils";
import { RefreshTokenInvalidError } from "./errors";
import { logger } from "./logger";

const OAUTH_REQUEST_TIMEOUT_MS = readEnv("TWITCH_OAUTH_TIMEOUT_MS");
const OAUTH_SUBSCRIPTIONS_PAGE_TIMEOUT_MS = Math.max(
  1000,
  readEnv("TWITCH_SUBSCRIPTIONS_PAGE_TIMEOUT_MS") ?? OAUTH_REQUEST_TIMEOUT_MS
);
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
  // ABS：ECONNREFUSED 發生在 connect 階段、保證未送達，補進可重試清單
  if (
    ["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND"].includes(
      code
    )
  ) {
    return true;
  }

  const message = (error.message || "").toLowerCase();
  return message.includes("timeout") || message.includes("socket hang up");
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 第 6 輪審查 JL：授權碼只能用一次。交換只在請求確定沒送出時重試
 * （DNS/連線拒絕）；逾時、ECONNRESET、5xx 可能已被 Twitch 處理，
 * 重試只會拿到 Invalid authorization code 並誤判 INVALID_GRANT。
 */
function isPreSendOAuthError(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response) return false;
  return ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(error.code || "");
}

/**
 * 第 6 輪審查 ABS：歧義錯誤＝Twitch 可能已處理請求（並輪替 refresh
 * token）但回應遺失：5xx，或無 response 且非送出前錯誤（逾時、
 * ECONNRESET 等）。429 是明確被拒、送出前錯誤保證未送達，兩者
 * 都不歧義。refresh 重試保留（沿用/未處理/輪替有寬限期時當場
 * 救回；不重試救不回已輪替遺失的 pair、只白白失敗一次），但
 * 歧義嘗試之後重試拿到的 400/401 不是 refresh 失效的證據——
 * 可能是自己第一次請求輪替掉的，AAR 世代守衛也擋不住（列上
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
  operation: () => Promise<T>,
  retryable: (error: unknown) => boolean = isRetryableOAuthError
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= OAUTH_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (!retryable(error) || attempt >= OAUTH_MAX_ATTEMPTS) {
        throw error;
      }

      const delayMs = Math.min(OAUTH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), 3000);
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
  // 第 6 輪審查 CR：不再請求 user:read:email，Twitch 不會回 email 欄位。
  profile_image_url?: string;
}

// 第 1 輪審查次要項目：登入時請求的 scope 清單（單一來源，auth.controller
// 與 auth.service 共用，避免手寫清單漂移）。
// 只列實際有用的 scope：channel:read:subscriptions
//（收益）、channel:manage:broadcast（快速操作中心）、bits:read（EventSub
// channel.cheer 訂閱需要授權方有 bits:read）、chat:read（聊天監聽）、
// chat:edit、user:read:follows（追蹤同步的過濾條件）。
// chat:edit 雖然程式碼沒有主動發訊息，但 ChatClient 不是 readOnly 模式，
// 依 twurple 要求連線時 token 必須同時有 chat:read 與 chat:edit；拿掉它
// 要同時改 readOnly: true 並在 dev 實測連線，留待以後。
// 已移除未使用的 scope：analytics:read:games、analytics:read:extensions、
// user:read:subscriptions、user:read:blocked_users、
// user:manage:blocked_users、whispers:read。
// 第 6 輪審查 CR：移除 user:read:email。email 存進 Streamer.email 後從未使用；
// GET /helix/users 不需任何 scope 就會回 id/login/display_name/
// profile_image_url，只有 email 欄位需要這個 scope。前端
// frontend/src/lib/auth/twitch-scopes.ts 要同步。
export const TWITCH_LOGIN_SCOPES = [
  // 實況主權限
  "channel:read:subscriptions",
  // Epic 4: 快速操作中心
  "channel:manage:broadcast", // 編輯標題/分類/標籤
  "bits:read", // 讀取 Bits 贊助
  // 觀眾權限
  "chat:read",
  "chat:edit",
  "user:read:follows", // Story 3.6: 追蹤同步
];

export class TwitchOAuthClient {
  private readonly clientId = env.twitchClientId;
  private readonly clientSecret = env.twitchClientSecret;
  private readonly redirectUri = env.twitchRedirectUri;
  private readonly tokenUrl = "https://id.twitch.tv/oauth2/token";
  private readonly userInfoUrl = "https://api.twitch.tv/helix/users";

  /**
   * 生成 Twitch 授權 URL
   * @param state 防止 CSRF 的隨機字串
   */
  public getOAuthUrl(state: string, options?: { redirectUri?: string; scopes?: string[] }): string {
    const scopes = options?.scopes ?? TWITCH_LOGIN_SCOPES;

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
    options?: { redirectUri?: string }
  ): Promise<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
    // Twitch 回應實際有 scope 欄位（授權成功的 scope 清單）；舊型別沒宣告，
    // auth.service 只能手寫清單存 DB，容易漂移。
    scope?: string[];
  }> {
    const response = await withOAuthRetry(
      () =>
        // AEL #34：secret 改放 form body，不進 URL query（URL 會被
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
            timeout: OAUTH_REQUEST_TIMEOUT_MS,
          }
        ),
      isPreSendOAuthError
    );
    return response.data;
  }

  public async getUserInfo(accessToken: string): Promise<TwitchUser> {
    const response = await withOAuthRetry(() =>
      axios.get(this.userInfoUrl, {
        headers: {
          "Client-Id": this.clientId,
          Authorization: `Bearer ${accessToken}`,
        },
        timeout: OAUTH_REQUEST_TIMEOUT_MS,
      })
    );
    return response.data.data?.[0] as TwitchUser;
  }

  /**
   * 讀取實況主訂閱資料並計算總數與分層統計
   */
  /**
   * 使用 Refresh Token 刷新 Access Token
   * @param refreshToken 有效的 refresh token
   * @returns 新的 access token 和 refresh token
   */
  public async refreshAccessToken(refreshToken: string): Promise<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
  }> {
    // ABS：記首次歧義嘗試（見 isAmbiguousOAuthError）。用物件而非
    // let，closure 內賦值才不會被 TS 窄化成 null。
    const state: { ambiguous: string | null } = { ambiguous: null };
    try {
      const response = await withOAuthRetry(async () => {
        try {
          // AEL #34：同 getAccessToken，secret/refresh_token 走 form body。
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
      return response.data;
    } catch (error: unknown) {
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        if (status === 400 || status === 401) {
          if (state.ambiguous !== null) {
            // ABS：歧義嘗試後的 400/401 不當失效證據（可能是自己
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

  public async getBroadcasterSubscriptions(
    broadcasterId: string,
    accessToken: string
  ): Promise<{
    total: number;
    byTier: { tier1: number; tier2: number; tier3: number };
  }> {
    const subscriptionsUrl = "https://api.twitch.tv/helix/subscriptions";
    const MAX_PAGES = 100;
    let total = 0;
    const byTier = { tier1: 0, tier2: 0, tier3: 0 };
    let cursor: string | undefined;
    let page = 0;
    // PJ：整體時間上限，每頁逾時 × 100 頁最壞掛約 33 分鐘
    const startedAt = Date.now();
    const OVERALL_TIMEOUT_MS = 60000;

    try {
      do {
        if (Date.now() - startedAt > OVERALL_TIMEOUT_MS) {
          throw new TimeoutError("Twitch subscriptions overall timed out", OVERALL_TIMEOUT_MS);
        }
        const params: Record<string, string | number | undefined> = {
          broadcaster_id: broadcasterId,
          first: 100,
          after: cursor,
        };

        const response = await axios.get(subscriptionsUrl, {
          headers: {
            "Client-Id": this.clientId,
            Authorization: `Bearer ${accessToken}`,
          },
          params,
          timeout: OAUTH_SUBSCRIPTIONS_PAGE_TIMEOUT_MS,
        });

        const subscriptions: Array<{ tier: string; user_id?: string }> = (
          response.data.data ?? []
        ).filter(
          (sub: { user_id?: string }) => sub.user_id !== broadcasterId // TR：排除本人
        );
        total += subscriptions.length;

        subscriptions.forEach((sub) => {
          switch (sub.tier) {
            case "1000":
              byTier.tier1++;
              break;
            case "2000":
              byTier.tier2++;
              break;
            case "3000":
              byTier.tier3++;
              break;
          }
        });

        cursor = response.data.pagination?.cursor;
        page += 1;
      } while (cursor && page < MAX_PAGES);

      if (cursor) {
        throw new Error(`Subscription pagination exceeded ${MAX_PAGES} pages`);
      }
    } catch (error: unknown) {
      if (error instanceof TimeoutError) throw error;
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        if (status === 401) {
          throw new Error("Unauthorized: Token may be expired or invalid");
        }
        if (status === 403) {
          throw new Error("Forbidden: Broadcaster ID does not match token user or missing scope");
        }
        if (status === 429) {
          throw new Error("Rate limit exceeded: Please try again later");
        }
        // PE：逾時保留型別，controller 才能回 504（PD 字串比對被
        // 下面的通用訊息改寫掉，正式路徑永遠比不到）
        if (!error.response && (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT")) {
          throw new TimeoutError(
            "Twitch subscriptions request timed out",
            OAUTH_SUBSCRIPTIONS_PAGE_TIMEOUT_MS
          );
        }
      }
      throw new Error("Failed to get broadcaster subscriptions from Twitch");
    }

    return { total, byTier };
  }
}

// 單例供方法形式使用
const clientInstance = new TwitchOAuthClient();

export async function exchangeCodeForToken(
  code: string,
  options?: { redirectUri?: string }
): Promise<{
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope?: string[];
}> {
  return clientInstance.getAccessToken(code, options);
}

export async function fetchTwitchUser(accessToken: string): Promise<TwitchUser> {
  return clientInstance.getUserInfo(accessToken);
}
