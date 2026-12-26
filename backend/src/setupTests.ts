import { tmpdir } from "os";
import { join } from "path";

// Jest setup file
// Mocks for global objects if needed
jest.setTimeout(30000); // 增加 Timeout 避免測試過早失敗

// 設置測試環境變數
process.env.VIEWER_TOKEN_ENCRYPTION_KEY = "dGVzdC1lbmNyeXB0aW9uLWtleS0zMi1ieXRlcyEhISE="; // 32 bytes base64
process.env.APP_JWT_SECRET = "test-jwt-secret-key";
process.env.TWITCH_CLIENT_ID = "test_client_id";
process.env.TWITCH_CLIENT_SECRET = "test_client_secret";
// 改用 PostgreSQL 後 db/prisma.ts 沒有 DATABASE_URL 會在載入時 throw（SQLite 時代會退回本機檔），
// 連帶讓所有 import 它的測試檔整個載入失敗。PrismaPg 要到第一次查詢才連線，給個不存在的位址即可；
// 真的需要資料庫的整合測試請自行設定（例如 TEST_POSTGRES_URL）
process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";

// 第 6 輪審查 NV：follow-sync 待刷新狀態預設寫 cwd/tmp，測試若漏 mock fs
// 會寫真實狀態檔並在下次跑時讀回污染；統一指到每 worker 各自的暫存路徑
process.env.FOLLOW_SYNC_STATE_PATH ??= join(
  tmpdir(),
  `follow-sync-maintenance-state-test-${process.env.JEST_WORKER_ID ?? "1"}.json`
);

// SI：明確設定 cron（同預設值）停用 SG 啟動補跑，避免測試受執行時刻影響
// AER：心跳 WAL 同理指到每 worker 暫存路徑（init 後才啟用，防污染）
process.env.HEARTBEAT_BUFFER_STATE_PATH ??= join(
  tmpdir(),
  `heartbeat-buffer-wal-test-${process.env.JEST_WORKER_ID ?? "1"}.jsonl`
);

process.env.SYNC_SUBSCRIPTIONS_CRON ??= "20 0 * * *";
