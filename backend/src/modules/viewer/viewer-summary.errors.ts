/**
 * viewer_channel_summary 查詢錯誤分類（rescore-2 #15）。
 *
 * 只有「schema 未就緒」（summary 表或欄位尚不存在，migration 未套用）
 * 才允許 getFollowedChannels 回退到來源重建；連線失敗、逾時、權限或
 * 未知錯誤都不是未就緒，跑更重的重建只會再打一次 DB 並掩蓋故障。
 * 以錯誤碼分類、不比對訊息子字串（專案慣例，見 utils/db-errors.ts）。
 * raw query 路徑實際形狀為 P2010 + SQLSTATE 藏在
 * meta.driverAdapterError.cause.originalCode（42P01/42703）；
 * P2021/P2022 為 Prisma ORM 路徑的表/欄位不存在碼，防禦性一併認。
 * 42501（權限）不認：設定問題應大聲失敗。
 */
import { sqlStateCode } from "../../utils/db-errors";

const SCHEMA_NOT_READY_PRISMA_CODES = new Set(["P2021", "P2022"]);
const SCHEMA_NOT_READY_SQLSTATES = new Set(["42P01", "42703"]);

export function isSummarySchemaNotReadyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && SCHEMA_NOT_READY_PRISMA_CODES.has(code)) return true;
  if (typeof code === "string" && SCHEMA_NOT_READY_SQLSTATES.has(code)) return true;
  const sqlState = sqlStateCode(error);
  return sqlState !== null && SCHEMA_NOT_READY_SQLSTATES.has(sqlState);
}
