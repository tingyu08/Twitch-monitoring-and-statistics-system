"use client";

import { useEffect, useState, useRef } from "react";
import { useLocale, useTranslations } from "next-intl";
import { viewerApi } from "@/lib/api/viewer";
import { claimAlertSlot } from "@/lib/alertSlot";
import { formatDateOrDash } from "@/lib/utils/format-date";
import type { PublicChannelVideo, PublicChannelClip } from "@/lib/api/streamer";
import Image from "next/image";

interface Props {
  channelId: string;
}

export function ChannelVideosSection({ channelId }: Props) {
  const t = useTranslations("streamer.pages.videos");
  const tCommon = useTranslations("common");
  const locale = useLocale();

  const [activeTab, setActiveTab] = useState<"vods" | "clips">("vods");
  const [videos, setVideos] = useState<PublicChannelVideo[]>([]);
  const [clips, setClips] = useState<PublicChannelClip[]>([]);
  const [loading, setLoading] = useState(false);
  // 第 6 輪審查 CF：記錄失敗的 `${channelId}:${tab}`，只在目前分頁顯示錯誤；
  // retryToken 變動會重新觸發 effect（失敗時不寫 loadedDataRef，所以不會被略過）
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  // MB：per-channel 已載入分頁 Set（videos/clips state 只有單頻道，
  // 跨頻道記 Set 會顯示錯頻道資料）；channelId 變就換新 Set
  const loadedDataRef = useRef<{ channelId: string; tabs: Set<"vods" | "clips"> } | null>(null);

  useEffect(() => {
    // 第 6 輪審查 CL：改用每個 effect 自己的 cancelled 旗標（比照 StreamHourlyDialog）。
    // 以前是全域 isFetchingRef：切分頁 / 換頻道時舊請求還在飛，新 effect 直接
    // return，舊請求結束後也不會補抓，新分頁停在空的「無資料」且沒有重試。
    // 現在新 effect 一律自己抓，舊請求的結果與 loading/錯誤狀態全部丟棄。
    let cancelled = false;

    async function fetchData() {
      const key = `${channelId}:${activeTab}`;

      if (loadedDataRef.current?.channelId !== channelId) {
        loadedDataRef.current = { channelId, tabs: new Set() };
      }
      // MB：已載入直接顯示；須關掉別的 effect 開的 loading，
      // 否則快速切分頁回來會永遠停在骨架（被 cancel 的 finally 不關）
      if (loadedDataRef.current.tabs.has(activeTab)) {
        setLoading(false);
        setErrorKey(null);
        return;
      }

      setLoading(true);
      setErrorKey(null);

      try {
        if (activeTab === "vods") {
          const res = await viewerApi.getChannelVideos(channelId, 1, 6);
          if (cancelled) return;
          setVideos(res.data);
        } else {
          const res = await viewerApi.getChannelClips(channelId, 1, 6);
          if (cancelled) return;
          setClips(res.data);
        }
        // 記錄已載入的資料
        loadedDataRef.current?.tabs.add(activeTab);
      } catch (error) {
        if (cancelled) return;
        // 第 6 輪審查 CF：失敗不寫 loadedDataRef，顯示錯誤與重試，而不是「無資料」
        console.error("Failed to fetch videos/clips", error);
        setErrorKey(key);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void fetchData();
    return () => {
      cancelled = true;
    };
  }, [channelId, activeTab, retryToken]);

  const hasError = errorKey === `${channelId}:${activeTab}`;

  return (
    <div className="theme-card p-6 mb-8">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-lg font-semibold theme-text-gradient flex items-center gap-2">
          {activeTab === "vods" ? <>📺 {t("latestVods")}</> : <>🎬 {t("topClips")}</>}
        </h2>

        <div className="flex bg-gray-100 dark:bg-white/5 rounded-lg p-1">
          <button
            onClick={() => setActiveTab("vods")}
            aria-pressed={activeTab === "vods"}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] ${
              activeTab === "vods"
                ? "bg-white dark:bg-purple-600 text-purple-600 dark:text-white shadow-sm"
                : "text-gray-600 dark:text-gray-300 hover:text-gray-700 dark:hover:text-white"
            }`}
          >
            {t("vods")}
          </button>
          <button
            onClick={() => setActiveTab("clips")}
            aria-pressed={activeTab === "clips"}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] ${
              activeTab === "clips"
                ? "bg-white dark:bg-purple-600 text-purple-600 dark:text-white shadow-sm"
                : "text-gray-600 dark:text-gray-300 hover:text-gray-700 dark:hover:text-white"
            }`}
          >
            {t("clips")}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {loading ? (
          // Loading Skeletons
          Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-48 bg-gray-200 dark:bg-white/5 animate-pulse rounded-xl" />
          ))
        ) : hasError ? (
          // ACN：納入 alert 槽位（一般 claim），與同頁 chunk 錯誤卡
          // 同波只播一次；骨架 div 帶 key、空狀態是 p，此 div 真重掛。
          <div
            ref={claimAlertSlot}
            className="col-span-full flex flex-col items-center gap-3 py-10 theme-text-muted bg-gray-50 dark:bg-white/5 rounded-xl border border-dashed border-gray-200 dark:border-white/10"
          >
            <p>{t("loadFailed")}</p>
            <button
              type="button"
              onClick={() => setRetryToken((n) => n + 1)}
              className="px-3 py-1.5 rounded-md text-sm font-medium bg-purple-600 text-white hover:bg-purple-700"
            >
              {tCommon("retry")}
            </button>
          </div>
        ) : activeTab === "vods" ? (
          videos.length > 0 ? (
            videos.map((v) => <VideoCard key={v.twitchVideoId} video={v} locale={locale} />)
          ) : (
            <p className="col-span-full text-center py-10 theme-text-muted bg-gray-50 dark:bg-white/5 rounded-xl border border-dashed border-gray-200 dark:border-white/10">
              {t("noVideos")}
            </p>
          )
        ) : clips.length > 0 ? (
          clips.map((c) => <ClipCard key={c.twitchClipId} clip={c} locale={locale} />)
        ) : (
          <p className="col-span-full text-center py-10 theme-text-muted bg-gray-50 dark:bg-white/5 rounded-xl border border-dashed border-gray-200 dark:border-white/10">
            {t("noClips")}
          </p>
        )}
      </div>
    </div>
  );
}

// 第 6 輪審查 ABB：卡片抽同檔子元件（主函式 197 行超基準 150），JSX 逐字
// 搬移、key 移到子元件上；兩卡 duration/日期/縮圖處理不同，不合併共用卡。
// 必須同檔：image-hosts.test.ts 鎖定 import next/image 的檔案清單。
function VideoCard({ video, locale }: { video: PublicChannelVideo; locale: string }) {
  const t = useTranslations("streamer.pages.videos");
  return (
    <a
      href={video.url}
      target="_blank"
      rel="noopener noreferrer"
      className="group relative block overflow-hidden theme-card hover:shadow-lg hover:shadow-purple-500/10 transition-[color,background-color,border-color,box-shadow,transform,opacity]"
    >
      <div className="aspect-video relative">
        {video.thumbnailUrl ? (
          <Image
            src={video.thumbnailUrl.replace("%{width}", "320").replace("%{height}", "180")}
            alt={video.title}
            fill
            sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
            className="object-cover transition-transform duration-500 group-hover:scale-105"
          />
        ) : (
          <div className="w-full h-full bg-gray-800 flex items-center justify-center text-gray-300 text-xs">
            {t("noThumbnail")}
          </div>
        )}
        <div className="absolute top-2 right-2 bg-black/80 backdrop-blur-sm text-white text-[10px] px-1.5 py-0.5 rounded font-mono">
          {video.duration}
        </div>
      </div>
      <div className="p-3">
        <h3
          className="font-medium text-sm line-clamp-2 leading-snug group-hover:text-purple-600 dark:group-hover:text-purple-200 transition-colors"
          title={video.title}
        >
          {video.title}
        </h3>
        <div className="mt-2 flex items-center justify-between text-xs theme-text-muted">
          <span>{formatDateOrDash(video.publishedAt, locale)}</span>
          <span className="flex items-center gap-1">👁️ {video.viewCount.toLocaleString()}</span>
        </div>
      </div>
    </a>
  );
}

function ClipCard({ clip, locale }: { clip: PublicChannelClip; locale: string }) {
  const t = useTranslations("streamer.pages.videos");
  return (
    <a
      href={clip.url}
      target="_blank"
      rel="noopener noreferrer"
      className="group relative block overflow-hidden theme-card hover:shadow-lg hover:shadow-purple-500/10 transition-[color,background-color,border-color,box-shadow,transform,opacity]"
    >
      <div className="aspect-video relative">
        {clip.thumbnailUrl ? (
          <Image
            src={clip.thumbnailUrl}
            alt={clip.title}
            fill
            sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
            className="object-cover transition-transform duration-500 group-hover:scale-105"
          />
        ) : (
          <div className="w-full h-full bg-gray-800 flex items-center justify-center text-gray-300 text-xs">
            {t("noThumbnail")}
          </div>
        )}
        <div className="absolute top-2 right-2 bg-black/80 backdrop-blur-sm text-white text-[10px] px-1.5 py-0.5 rounded font-mono">
          {Math.round(clip.duration)}s
        </div>
      </div>
      <div className="p-3">
        <h3
          className="font-medium text-sm line-clamp-2 leading-snug group-hover:text-purple-600 dark:group-hover:text-purple-200 transition-colors"
          title={clip.title}
        >
          {clip.title}
        </h3>
        <div className="mt-2 flex items-center justify-between text-xs theme-text-muted">
          <span>{formatDateOrDash(clip.createdAt, locale)}</span>
          <span className="flex items-center gap-1">👁️ {clip.viewCount.toLocaleString()}</span>
        </div>
      </div>
    </a>
  );
}
