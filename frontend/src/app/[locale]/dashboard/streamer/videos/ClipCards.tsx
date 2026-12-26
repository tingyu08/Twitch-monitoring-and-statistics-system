"use client";

import { useTranslations } from "next-intl";
import Image from "next/image";

import type { StreamerClip } from "@/lib/api/streamer";

// 第 6 輪審查 AAQ：自 videos/page.tsx 逐字抽出（函式行數降至基準 150
// 以下、移出凍結上限表）。回傳 fragment、必須放在 page 的 grid 容器
// 內（loading/空狀態靠 col-span-full 撐滿整列）。與 VideoCards 的
// 卡片去重（badge/meta slot）列殘餘，本批逐字搬移方便核對。
export function ClipCards({
  clips,
  loading,
  hasError,
}: {
  clips: StreamerClip[];
  loading: boolean;
  hasError: boolean;
}) {
  const tv = useTranslations("streamer.pages.videos");

  if (loading) {
    return (
      <div className="col-span-full py-10 text-center theme-text-muted">{tv("loadingClips")}</div>
    );
  }
  if (clips.length === 0 && !hasError) {
    return <div className="col-span-full py-10 text-center theme-text-muted">{tv("noClips")}</div>;
  }
  return (
    <>
      {clips.map((c) => (
        <div
          key={c.twitchClipId}
          className="group relative theme-card overflow-hidden hover:shadow-lg hover:-translate-y-1 transition duration-300"
        >
          <a href={c.url} target="_blank" rel="noopener noreferrer" className="block">
            <div className="aspect-video relative bg-black">
              {/* AAV：thumbnailUrl 可為 null，空 src 會破圖，無縮圖只留黑底與 badge */}
              {c.thumbnailUrl && (
                <Image
                  src={c.thumbnailUrl}
                  alt={c.title}
                  fill
                  className="object-cover group-hover:scale-105 transition-transform duration-500"
                />
              )}
              <div className="absolute bottom-2 right-2 bg-black/80 text-white text-xs px-1.5 py-0.5 rounded font-mono">
                {Math.round(c.duration)}s
              </div>
            </div>
            <div className="p-4">
              <h3
                className="font-medium text-sm line-clamp-2 h-10 mb-2 theme-text-primary group-hover:text-purple-700 dark:group-hover:text-purple-300 transition-colors"
                title={c.title}
              >
                {c.title}
              </h3>
              <div className="flex items-center justify-between text-xs theme-text-secondary">
                <span className="line-clamp-1">{c.creatorName}</span>
                <span className="flex items-center gap-1 font-medium text-purple-700 dark:text-purple-300">
                  👁️ {c.viewCount.toLocaleString()}
                </span>
              </div>
            </div>
          </a>
        </div>
      ))}
    </>
  );
}
