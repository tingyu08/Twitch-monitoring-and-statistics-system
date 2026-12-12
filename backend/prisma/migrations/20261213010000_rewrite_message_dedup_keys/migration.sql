-- 第 6 輪審查 HD：既有 messageDedupKey 是含原文的裸 sha256，可字典還原。
-- 改寫為不可逆的 legacy 標記（dedup 只需短期有效，改寫不影響正確性）。
-- 大表請離峰執行，或先分批 UPDATE ... WHERE id IN (SELECT id ... LIMIT 5000)，
-- 之後本 migration 幾乎 no-op。HO：h1: 是新程式的 HMAC key，排除不改寫，
-- 部署與 migration 先後順序皆可，補跑也安全。
UPDATE "viewer_channel_messages"
SET "messageDedupKey" = 'legacy:' || id
WHERE "messageDedupKey" NOT LIKE 'legacy:%'
  AND "messageDedupKey" NOT LIKE 'h1:%';
