-- 第 6 輪審查 OA：清除訊息標記，擋記憶體緩衝舊訊息在清除後寫回。
CREATE TABLE "viewer_message_clear_markers" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "channelId" TEXT,
    "clearedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "viewer_message_clear_markers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "viewer_message_clear_markers_viewerId_clearedAt_idx" ON "viewer_message_clear_markers"("viewerId", "clearedAt");

ALTER TABLE "viewer_message_clear_markers" ADD CONSTRAINT "viewer_message_clear_markers_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
