import Image from "next/image";

import type { ViewerChannelStats } from "@/lib/api/viewer";
import { DELETED_CHANNEL_NAME } from "@/lib/deleted-channel";

import { buildAvatarUrl } from "../viewerDashboard.helpers";

// 自 [channelId]/page.tsx 抽出，JSX 與文案不變；
// section 地標標籤留在頁面，只拆其內部（避開平行地標批次的衝突面）。
export function ChannelProfileHeader({
  t,
  channel,
  onViewFootprint,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  channel: ViewerChannelStats["channel"];
  onViewFootprint: () => void;
}) {
  // 已匿名化的刪帳頻道名稱不是 Twitch login，不顯示 @名稱與外連
  const isDeletedChannel = channel.name === DELETED_CHANNEL_NAME;
  return (
    <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
      <div className="flex items-center gap-6">
        <div className="relative shrink-0">
          {/* 後端無頭像回 ""，直接用會渲染空 src 破圖，走 ui-avatars fallback */}
          <Image
            src={buildAvatarUrl(channel)}
            alt={channel.displayName}
            width={80}
            height={80}
            className="w-20 h-20 rounded-full border-4 border-purple-500/50 ring-4 ring-purple-500/20 object-cover shadow-xl"
            priority
          />

          {channel.isLive && (
            <span className="absolute -bottom-2 left-1/2 -translate-x-1/2 px-2 py-0.5 bg-red-600 text-white text-[10px] font-bold rounded-full uppercase tracking-wider border border-slate-800">
              LIVE
            </span>
          )}
        </div>

        {/* 頻道名沒有空格可斷行，放不下時 @名稱先換到下一行，單一名稱
            仍放不下才從中斷開。外層與 @名稱都須 min-w-0：flex 子項預設
            不縮到比最小內容寬度窄，只靠 wrap-anywhere 時 WebKit 上的
            @名稱仍停在整串寬度，手機整頁會被撐寬。@ 與名稱併成單一
            字串，與 WebKit 上能斷行的麵包屑同形。 */}
        <div className="min-w-0">
          <h1 className="text-3xl theme-text-gradient mb-1 flex flex-wrap items-center gap-x-3 wrap-anywhere">
            {channel.displayName}

            {!isDeletedChannel && (
              <span className="min-w-0 text-lg font-normal theme-text-muted font-mono">
                {`@${channel.name}`}
              </span>
            )}
          </h1>

          {!isDeletedChannel && (
            <a
              href={`https://twitch.tv/${channel.name}`}
              target="_blank"
              rel="noopener noreferrer"
              className="theme-text-secondary text-sm flex items-center gap-1 hover:underline hover:text-purple-600 dark:hover:text-purple-300 transition-colors w-fit"
            >
              {t("channel.goToWatch")}

              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                />
              </svg>
            </a>
          )}
        </div>
      </div>

      <button
        onClick={onViewFootprint}
        className="px-5 py-2.5 theme-btn-primary rounded-xl shadow-lg shadow-purple-900/20 font-bold transition-[color,background-color,border-color,box-shadow,transform,opacity] transform hover:-translate-y-1 hover:shadow-purple-900/40 flex items-center gap-2 border border-white/10"
      >
        <span className="text-xl">🏆</span>

        {t("channel.viewFootprint")}
      </button>
    </div>
  );
}
