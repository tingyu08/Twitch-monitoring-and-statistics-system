-- SM：已匿名化者的審計列清空 IP/User-Agent
UPDATE "privacy_audit_logs" AS log
SET "ipAddress" = NULL, "userAgent" = NULL
FROM "viewers" AS viewer
WHERE log."viewerId" = viewer."id"
  AND viewer."isAnonymized" = true
  AND (log."ipAddress" IS NOT NULL OR log."userAgent" IS NOT NULL);
