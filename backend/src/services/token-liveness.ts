/**
 * 登入不降級保留舊 token 前的存活探測。
 *
 * 保留條件原本只看 DB 狀態與 scope：實況主改密碼或在 Twitch
 * 解除連結後，舊 token 已死卻仍被保留，剛拿到的新 token 還會
 * 在延遲撤銷時被撤掉。本模組在登入交易之前探測舊列是否還活著，
 * 判定交回 auth.service 在交易內套用（交易重讀的列才是權威，
 * 探測只提供證據）。獨立成模組是為了讓 auth 測試能 mock 它，
 * 不必連帶載入 token-refresh 的 OAuth client。
 *
 * 判定三態：
 * - alive：validate 成功且身分/scope 核對通過，或 refresh 成功。
 * - dead：refresh 確定解不開、refresh 被 Twitch 拒絕、validate
 *   回報的身分不符，或實際 scope 已不再涵蓋新授權。此時不保留。
 * - unknown：讀列失敗、逾時、網路暫時失敗等無法判定。保留舊列
 *   （暫時性失敗不降級），之後每日驗證會再判。
 * 本函式永不拋錯，探測失敗不可讓登入失敗。
 *
 * access 解不開但 refresh 解得開時走 refresh 探測，成功即自癒
 * （refresh 落庫會重寫 access），不可直接判 dead。
 * validate 只在 access 未過期（或到期未知）時打，避免過期必回
 * 401 的無效請求；401 只證明 access 已死，仍要 refresh 探測
 * 確認 refresh 是否還活著。
 */
import { prisma } from "../db/prisma";
import { decryptToken } from "../utils/crypto.utils";
import { logger } from "../utils/logger";
import { withTimeout } from "../utils/timeout.utils";
import { AccountType, TokenStatus } from "../types/db-values";
import {
  parseStoredScopes,
  shouldKeepExistingToken,
  validateTwitchAccessToken,
} from "../utils/twitch-oauth.client";
import { refreshAndPersistToken, isRefreshTokenInvalidError } from "./token-refresh";
import { TokenRevokedError } from "../utils/errors";

export interface TokenLivenessProbe {
  tokenId: string;
  /**
   * 探測當下的 refresh 明文。世代認明文不認密文（重加密只換
   * 密文、明文不變），交易內列的 refresh 明文相同才套用 dead
   * 判定；refresh 解不開時為 null，該情況由交易內的解密檢查
   * 直接擋下，不靠本欄位。
   */
  refreshPlain: string | null;
  verdict: "alive" | "dead" | "unknown";
}

export interface ProbeKeepCandidateOptions {
  streamerId: string;
  /** 本次登入實際拿到的 scope */
  grantedScopes: string[];
  isPinnedBot: boolean;
  /** 本次登入的 Twitch user id，validate 回報不符時判 dead */
  twitchUserId: string;
  /** 讀列、validate、refresh 合計的總時限（毫秒） */
  budgetMs: number;
}

// access 剩餘壽命低於此值就直接 refresh 探測，不打 validate：
// 接近到期時 validate 的 401 分不出過期與撤銷，反正都要 refresh。
const VALIDATE_MIN_REMAINING_MS = 30_000;

/**
 * 探測「會被不降級保留」的舊 token 是否還活著。
 * 無舊列、scope 判定本來就不保留、或讀列失敗時回 null，
 * 呼叫端照交易內的 scope 與解密檢查決定。
 */
export async function probeKeepCandidateToken(
  options: ProbeKeepCandidateOptions
): Promise<TokenLivenessProbe | null> {
  const deadlineAt = Date.now() + options.budgetMs;
  const remainingMs = () => deadlineAt - Date.now();

  let row:
    | {
        id: string;
        scopes: string;
        accessToken: string;
        refreshToken: string | null;
        expiresAt: Date | null;
      }
    | undefined;
  try {
    const rows = await withTimeout(
      prisma.twitchToken.findMany({
        where: {
          streamerId: options.streamerId,
          ownerType: AccountType.STREAMER,
          status: TokenStatus.ACTIVE,
          refreshToken: { not: null },
        },
        select: { id: true, scopes: true, accessToken: true, refreshToken: true, expiresAt: true },
        orderBy: { updatedAt: "desc" },
        take: 1,
      }),
      Math.max(remainingMs(), 1),
      "token liveness probe lookup timed out"
    );
    row = rows[0];
  } catch (error) {
    logger.warn("Auth", "Token liveness probe lookup failed; keeping by scope check only", {
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return null;
  }
  if (!row || !row.refreshToken) return null;

  const wouldKeep = shouldKeepExistingToken({
    existingScopes: parseStoredScopes(row.scopes),
    newScopes: options.grantedScopes,
    isPinnedBot: options.isPinnedBot,
  });
  if (!wouldKeep) return null;

  let refreshPlain: string;
  try {
    refreshPlain = decryptToken(row.refreshToken);
  } catch {
    // refresh 解不開就永遠刷新不了，保留只會留下死列。
    logger.warn("Auth", "Existing token refresh cannot be decrypted; not keeping it");
    return { tokenId: row.id, refreshPlain: null, verdict: "dead" };
  }

  const probe = (verdict: TokenLivenessProbe["verdict"]): TokenLivenessProbe => ({
    tokenId: row.id,
    refreshPlain,
    verdict,
  });

  let accessPlain: string | null = null;
  try {
    accessPlain = decryptToken(row.accessToken);
  } catch {
    accessPlain = null;
  }

  const accessFresh =
    row.expiresAt === null || row.expiresAt.getTime() - Date.now() > VALIDATE_MIN_REMAINING_MS;
  if (accessPlain !== null && accessFresh && remainingMs() > 0) {
    const verdict = await validateStep(accessPlain, remainingMs(), options);
    // null 表示 access 已死，落到 refresh 探測確認 refresh。
    if (verdict !== null) return probe(verdict);
  }

  if (remainingMs() <= 0) return probe("unknown");
  try {
    // 逾時後 refresh flight 在背景繼續：成功落庫無害，失敗由
    // 每日驗證再判。Promise.race 已掛 handler，不會變成
    // unhandled rejection。
    await withTimeout(
      refreshAndPersistToken(row.id, row.refreshToken),
      remainingMs(),
      "token liveness probe refresh timed out"
    );
    return probe("alive");
  } catch (error) {
    if (isRefreshTokenInvalidError(error) || error instanceof TokenRevokedError) {
      logger.warn("Auth", "Existing token refresh is dead; not keeping it");
      return probe("dead");
    }
    return probe("unknown");
  }
}

/**
 * validate 探測一步：回判定，或 null 表示 access 已死、
 * 須再以 refresh 探測確認 refresh 是否還活著。
 */
async function validateStep(
  accessPlain: string,
  timeoutMs: number,
  options: ProbeKeepCandidateOptions
): Promise<TokenLivenessProbe["verdict"] | null> {
  const validation = await validateTwitchAccessToken(accessPlain, timeoutMs).catch(
    () => ({ outcome: "transient" }) as const
  );
  if (validation.outcome === "transient") return "unknown";
  if (validation.outcome === "invalid") return null;
  if (validation.userId !== null && validation.userId !== options.twitchUserId) {
    logger.warn("Auth", "Existing token belongs to a different Twitch user; not keeping it");
    return "dead";
  }
  // DB 存的 scope 可能是舊的手寫清單，以 Twitch 實際授權為準
  // 重跑保留判定；實際 scope 已縮減就不再保留。
  if (
    validation.scopes !== null &&
    !shouldKeepExistingToken({
      existingScopes: validation.scopes,
      newScopes: options.grantedScopes,
      isPinnedBot: options.isPinnedBot,
    })
  ) {
    logger.warn("Auth", "Existing token actual scopes no longer cover login; not keeping it");
    return "dead";
  }
  return "alive";
}
