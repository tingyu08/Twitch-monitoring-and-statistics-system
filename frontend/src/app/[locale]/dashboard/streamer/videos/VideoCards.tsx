"use client";

import { useTranslations } from "next-intl";
import Image from "next/image";

import type { StreamerVideo } from "@/lib/api/streamer";
import { formatDateOrDash } from "@/lib/utils/format-date";

// 第 6 輪審查 AAQ：自 videos/page.tsx 逐字抽出（函式行數降至基準 150
// 以下、移出凍結上限表）。回傳 fragment、必須放在 page 的 grid 容器
// 內（loading/空狀態靠 col-span-full 撐滿整列）。
export function VideoCards({
  videos,
  loading,
  hasError,
  locale,
}: {
  videos: StreamerVideo[];
  loading: boolean;
  hasError: boolean;
  locale: string;
}) {
  const tv = useTranslations("streamer.pages.videos");

  if (loading) {
    return (
      <div className="col-span-full py-10 text-center theme-text-muted">{tv("loadingVideos")}</div>
    );
  }
  if (videos.length === 0 && !hasError) {
    return (
      <div className="col-span-full py-10 text-center theme-text-muted">
        {tv("noVideos")} - {tv("noVideosDesc")}
      </div>
    );
  }
  return (
    <>
      {videos.map((v) => (
        <div
          key={v.twitchVideoId}
          className="group relative theme-card overflow-hidden hover:shadow-lg hover:-translate-y-1 transition duration-300"
        >
          <a href={v.url} target="_blank" rel="noopener noreferrer" className="block">
            <div className="aspect-video relative bg-black">
              {/* AAV：thumbnailUrl 可為 null，空 src 會破圖，無縮圖只留黑底與 badge */}
              {v.thumbnailUrl && (
                <Image
                  src={v.thumbnailUrl}
                  alt={v.title}
                  fill
                  className="object-cover group-hover:scale-105 transition-transform duration-500"
                />
              )}
              <div className="absolute bottom-2 right-2 bg-black/80 text-white text-xs px-1.5 py-0.5 rounded font-mono">
                {v.duration}
              </div>
            </div>
            <div className="p-4">
              <h3
                className="font-medium text-sm line-clamp-2 h-10 mb-2 theme-text-primary group-hover:text-purple-700 dark:group-hover:text-purple-300 transition-colors"
                title={v.title}
              >
                {v.title}
              </h3>
              <div className="flex items-center justify-between text-xs theme-text-secondary">
                <span>{formatDateOrDash(v.createdAt, locale)}</span>
                <span className="flex items-center gap-1 font-medium text-purple-700 dark:text-purple-300">
                  👁️ {v.viewCount.toLocaleString()}
                </span>
              </div>
            </div>
          </a>
        </div>
      ))}
    </>
  );
}
