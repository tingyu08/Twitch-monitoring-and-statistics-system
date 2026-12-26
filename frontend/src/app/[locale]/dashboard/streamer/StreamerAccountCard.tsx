"use client";

import type { StreamerInfo } from "@/lib/api/auth";

// 第 6 輪審查 AAL：自 streamer/page.tsx 抽出，JSX 與文案不變。
export function StreamerAccountCard({
  t,
  user,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  user: StreamerInfo | null;
}) {
  return (
    <div className="theme-card p-6 h-full">
      <h2 className="text-xl font-semibold mb-4 theme-text-gradient">{t("accountInfo")}</h2>
      <div className="space-y-3">
        <div className="flex justify-between border-b border-purple-100 dark:border-white/10 pb-2">
          <span className="theme-text-secondary">{t("displayName")}</span>
          <span className="theme-text-primary">{user?.displayName}</span>
        </div>
        <div className="flex justify-between border-b border-purple-100 dark:border-white/10 pb-2">
          <span className="theme-text-secondary">{t("twitchId")}</span>
          <span className="text-xs font-mono theme-text-muted">{user?.twitchUserId}</span>
        </div>
        <div className="flex justify-between border-b border-purple-100 dark:border-white/10 pb-2">
          <span className="theme-text-secondary">{t("systemId")}</span>
          <span className="text-xs font-mono theme-text-muted">{user?.streamerId}</span>
        </div>
        <div className="flex justify-between border-b border-purple-100 dark:border-white/10 pb-2">
          <span className="theme-text-secondary">{t("channelLink")}</span>
          <a
            href={user?.channelUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-purple-600 dark:text-purple-300 hover:text-purple-700 dark:hover:text-purple-200 text-sm truncate max-w-[200px]"
          >
            {user?.channelUrl}
          </a>
        </div>
      </div>
    </div>
  );
}
