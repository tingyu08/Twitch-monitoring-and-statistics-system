/**
 * Timeout Utilities
 *
 * 提供 Promise 超時保護功能，用於防止外部 API 呼叫無限等待。
 *
 * @module timeout.utils
 * @example
 * ```typescript
 * import { withTimeout, API_TIMEOUT_MS } from './timeout.utils';
 *
 * // 基本用法
 * const result = await withTimeout(
 *   fetchData(),
 *   API_TIMEOUT_MS.MEDIUM,
 *   'Data fetch timed out'
 * );
 *
 * // 錯誤處理
 * try {
 *   await withTimeout(slowOperation(), 5000);
 * } catch (error) {
 *   if (error instanceof TimeoutError) {
 *     console.log('Operation timed out');
 *   }
 * }
 * ```
 */

/**
 * 為 Promise 添加超時保護
 *
 * @template T - Promise 回傳的類型
 * @param {Promise<T>} promise - 要執行的 Promise
 * @param {number} timeoutMs - 超時時間（毫秒）
 * @param {string} [errorMessage='Operation timed out'] - 超時時的錯誤訊息
 * @returns {Promise<T>} Promise 結果
 * @throws {TimeoutError} 當操作超時時拋出
 *
 * @example
 * ```typescript
 * const channelInfo = await withTimeout(
 *   twitchApi.getChannel('user123'),
 *   10000,
 *   'Twitch API request timed out'
 * );
 * ```
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  errorMessage = "Operation timed out",
  // 機器可讀錯誤碼，呼叫端以 code 判斷流程，
  // 不再比對 errorMessage 文案（文案只呈現/記錄）。
  code?: string
): Promise<T> {
  let timeoutId: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new TimeoutError(errorMessage, timeoutMs, code));
    }, timeoutMs);
  });

  try {
    const result = await Promise.race([promise, timeoutPromise]);
    return result;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * 自定義超時錯誤類
 *
 * @class TimeoutError
 * @extends {Error}
 *
 * @property {number} timeoutMs - 設定的超時時間（毫秒）
 * @property {boolean} isTimeout - 用於類型檢查的標記，始終為 true
 *
 * @example
 * ```typescript
 * throw new TimeoutError('API request timed out', 10000);
 * ```
 */
export class TimeoutError extends Error {
  public readonly timeoutMs: number;
  public readonly isTimeout = true;
  /** 區分「哪一層逾時」的穩定錯誤碼，未指定為 undefined。 */
  public readonly code: string | undefined;

  constructor(message: string, timeoutMs: number, code?: string) {
    super(message);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
    this.code = code;
    Object.setPrototypeOf(this, TimeoutError.prototype);
  }
}

/** 以型別+錯誤碼判斷特定逾時，取代 message 文案比對。 */
export function isTimeoutWithCode(error: unknown, code: string): error is TimeoutError {
  return error instanceof TimeoutError && error.code === code;
}

/**
 * 單次 Twurple 呼叫逾時。Twurple 無請求逾時，半開連線會卡約 300 秒
 * （undici headersTimeout），故 Helix 呼叫與 addUserForToken 一律包
 * withTimeout 用此值。調低前注意 addUserForToken 內部最多依序
 * 驗證/刷新/再驗證 3 個請求，太低會誤殺刷新路徑；調高前注意訂閱
 * 同步的整體逾時預算與影片同步看門狗的推算都以此值為前提。
 */
export const TWURPLE_REQUEST_TIMEOUT_MS = 15000;

/**
 * API 請求的預設超時時間（毫秒）
 *
 * @constant
 * @property {number} SHORT - 5 秒，適用於簡單查詢
 * @property {number} MEDIUM - 10 秒，適用於一般 API 呼叫
 * @property {number} LONG - 30 秒，適用於複雜查詢或批量操作
 *
 * @example
 * ```typescript
 * // 簡單查詢使用 SHORT
 * await withTimeout(simpleQuery(), API_TIMEOUT_MS.SHORT);
 *
 * // 批量操作使用 LONG
 * await withTimeout(batchOperation(), API_TIMEOUT_MS.LONG);
 * ```
 */
export const API_TIMEOUT_MS = {
  SHORT: 5000, // 5 秒 - 簡單查詢
  MEDIUM: 10000, // 10 秒 - 一般 API 呼叫
  LONG: 30000, // 30 秒 - 複雜查詢或批量操作
};
