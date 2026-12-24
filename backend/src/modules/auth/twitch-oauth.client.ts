import axios from "axios";
import { env } from "../../config/env";
import { TimeoutError } from "../../utils/timeout.utils";

const OAUTH_REQUEST_TIMEOUT_MS = Number(process.env.TWITCH_OAUTH_TIMEOUT_MS || 20000);
const OAUTH_SUBSCRIPTIONS_PAGE_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.TWITCH_SUBSCRIPTIONS_PAGE_TIMEOUT_MS || OAUTH_REQUEST_TIMEOUT_MS)
);
const OAUTH_MAX_ATTEMPTS = Math.max(Number(process.env.TWITCH_OAUTH_MAX_ATTEMPTS || 3), 1);
const OAUTH_RETRY_BASE_DELAY_MS = Number(process.env.TWITCH_OAUTH_RETRY_BASE_DELAY_MS || 400);

function isRetryableOAuthError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) {
    return false;
  }

  const status = error.response?.status;
  if (status === 429 || (status !== undefined && status >= 500)) {
    return true;
  }

  const code = error.code || "";
  if (["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "ENOTFOUND"].includes(code)) {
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
        axios.post(this.tokenUrl, null, {
        params: {
          client_id: this.clientId,
          client_secret: this.clientSecret,
          code,
          grant_type: "authorization_code",
          redirect_uri: options?.redirectUri ?? this.redirectUri,
        },
          timeout: OAUTH_REQUEST_TIMEOUT_MS,
        }),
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
    try {
      const response = await withOAuthRetry(() =>
        axios.post(this.tokenUrl, null, {
          params: {
            client_id: this.clientId,
            client_secret: this.clientSecret,
            grant_type: "refresh_token",
            refresh_token: refreshToken,
          },
          timeout: OAUTH_REQUEST_TIMEOUT_MS,
        })
      );
      return response.data;
    } catch (error: unknown) {
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        if (status === 400) {
          throw new Error("Refresh token is invalid or expired. User needs to re-authenticate.");
        }
        /* istanbul ignore next - same re-auth path as 400, retained for clarity */
        if (status === 401) {
          throw new Error("Refresh token is invalid or expired. User needs to re-authenticate.");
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
          throw new TimeoutError(
            "Twitch subscriptions overall timed out",
            OVERALL_TIMEOUT_MS
          );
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

        const subscriptions: Array<{ tier: string; user_id?: string }> =
          (response.data.data ?? []).filter(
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
