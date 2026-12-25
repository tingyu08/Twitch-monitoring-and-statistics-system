"use client";

import { useEffect, useState } from "react";

import { useLocale, useTranslations } from "next-intl";

import {
  getStreamerVideos,
  getStreamerClips,
  type StreamerVideo,
  type StreamerClip,
} from "@/lib/api/streamer";

import { ArrowLeft } from "lucide-react";

import Link from "next/link";

import Image from "next/image";

export default function VideosPage() {
  const t = useTranslations("streamer");

  const tv = useTranslations("streamer.pages.videos");

  const locale = useLocale();
  const [activeTab, setActiveTab] = useState<"videos" | "clips">("videos");

  // Videos State

  const [videos, setVideos] = useState<StreamerVideo[]>([]);

  const [videosPage, setVideosPage] = useState(1);

  const [videosTotalPages, setVideosTotalPages] = useState(1);

  const [loadingVideos, setLoadingVideos] = useState(false);

  // Clips State

  const [clips, setClips] = useState<StreamerClip[]>([]);

  const [clipsPage, setClipsPage] = useState(1);

  const [clipsTotalPages, setClipsTotalPages] = useState(1);

  const [loadingClips, setLoadingClips] = useState(false);

  // VB：載入失敗與「沒有內容」分開顯示，失敗保留原清單並提供重試
  const [videosError, setVideosError] = useState(false);
  const [clipsError, setClipsError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    // 第 6 輪審查 EM：請求失敗（含後端首頁同步 Twitch 失敗）不再留下 unhandled rejection，
    // log 只在 dev 輸出。VB：失敗不再冒充空狀態，改顯示錯誤與重試、保留原清單。

    const handleError = (error: unknown) => {
      if (process.env.NODE_ENV === "development") {
        console.error("Failed to load streamer videos/clips", error);
      }
    };

    // 第 6 輪審查 GW：快速翻頁時舊回應不得覆蓋新頁

    let cancelled = false;

    if (activeTab === "videos") {
      setLoadingVideos(true);

      getStreamerVideos(videosPage)
        .then((res) => {
          if (cancelled) return;

          setVideos(res.data);

          setVideosTotalPages(res.totalPages);

          setVideosError(false);
        })

        .catch((error: unknown) => {
          if (cancelled) return;

          handleError(error);

          setVideosError(true);
        })

        .finally(() => {
          if (!cancelled) setLoadingVideos(false);
        });
    } else {
      setLoadingClips(true);

      getStreamerClips(clipsPage)
        .then((res) => {
          if (cancelled) return;

          setClips(res.data);

          setClipsTotalPages(res.totalPages);

          setClipsError(false);
        })

        .catch((error: unknown) => {
          if (cancelled) return;

          handleError(error);

          setClipsError(true);
        })

        .finally(() => {
          if (!cancelled) setLoadingClips(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [activeTab, videosPage, clipsPage, retryNonce]);

  const handleTabChange = (tab: "videos" | "clips") => {
    setActiveTab(tab);

    if (tab === "videos") setVideosPage(1);
    else setClipsPage(1);
  };

  return (
    <main className="container px-4 py-8 mx-auto max-w-7xl animate-in fade-in zoom-in-95 duration-500">
      {/* ZZ：補 main 地標（原 div，版面不變） */}
      <div className="mb-6">
        <Link
          href="/dashboard/streamer"

          className="inline-flex items-center gap-2 text-gray-500 hover:text-purple-600 dark:text-gray-400 dark:hover:text-purple-400 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />

          <span className="font-medium">{t("backToDashboard")}</span>
        </Link>
      </div>

      <div className="mb-8 space-y-2">
        <h1 className="text-3xl font-bold theme-text-gradient">{t("videosLibrary")}</h1>

        <p className="theme-text-secondary text-lg">{t("videosLibraryDesc")}</p>
      </div>

      {/* Tabs */}

      <div className="flex bg-gray-100 dark:bg-white/5 rounded-xl p-1 mb-8 w-fit">
        <button
          className={`px-6 py-2.5 rounded-lg font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] ${
            activeTab === "videos"
              ? "bg-white dark:bg-purple-600 text-purple-600 dark:text-white shadow-sm"
              : "text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300"
          }`}

          onClick={() => handleTabChange("videos")}
        >
          {tv("latestVods")}
        </button>

        <button
          className={`px-6 py-2.5 rounded-lg font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] ${
            activeTab === "clips"
              ? "bg-white dark:bg-purple-600 text-purple-600 dark:text-white shadow-sm"
              : "text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300"
          }`}

          onClick={() => handleTabChange("clips")}
        >
          {tv("topClips")}
        </button>
      </div>

      {(activeTab === "videos" ? videosError : clipsError) && (
        <div className="mb-6 flex items-center gap-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          <span>{tv("loadFailed")}</span>
          <button
            type="button"
            onClick={() => setRetryNonce((n) => n + 1)}
            className="rounded-lg bg-white px-3 py-1 text-sm font-medium shadow-sm dark:bg-white/10"
          >
            {tv("retry")}
          </button>
        </div>
      )}

      {/* Content */}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        {activeTab === "videos" ? (
          // Videos List

          loadingVideos ? (
            <div className="col-span-full py-10 text-center text-gray-500">
              {tv("loadingVideos")}
            </div>
          ) : videos.length === 0 && !videosError ? (
            <div className="col-span-full py-10 text-center text-gray-500">
              {tv("noVideos")} - {tv("noVideosDesc")}
            </div>
          ) : (
            videos.map((v) => (
              <div
                key={v.twitchVideoId}

                className="group relative theme-card overflow-hidden hover:shadow-lg hover:-translate-y-1 transition duration-300"
              >
                <a
                  href={v.url}

                  target="_blank"

                  rel="noopener noreferrer"

                  className="block"
                >
                  <div className="aspect-video relative bg-black">
                    <Image
                      src={v.thumbnailUrl || ""}

                      alt={v.title}

                      fill

                      className="object-cover group-hover:scale-105 transition-transform duration-500"
                    />

                    <div className="absolute bottom-2 right-2 bg-black/80 text-white text-xs px-1.5 py-0.5 rounded font-mono">
                      {v.duration}
                    </div>
                  </div>

                  <div className="p-4">
                    <h3
                      className="font-medium text-sm line-clamp-2 h-10 mb-2 theme-text-primary group-hover:text-purple-500 transition-colors"

                      title={v.title}
                    >
                      {v.title}
                    </h3>

                    <div className="flex items-center justify-between text-xs theme-text-secondary">
                      <span>{new Date(v.createdAt).toLocaleDateString(locale)}</span>

                      <span className="flex items-center gap-1 font-medium text-purple-500">
                        👁️ {v.viewCount.toLocaleString()}
                      </span>
                    </div>
                  </div>
                </a>
              </div>
            ))
          )
        ) : // Clips List

        loadingClips ? (
          <div className="col-span-full py-10 text-center text-gray-500">{tv("loadingClips")}</div>
        ) : clips.length === 0 && !clipsError ? (
          <div className="col-span-full py-10 text-center text-gray-500">{tv("noClips")}</div>
        ) : (
          clips.map((c) => (
            <div
              key={c.twitchClipId}

              className="group relative theme-card overflow-hidden hover:shadow-lg hover:-translate-y-1 transition duration-300"
            >
              <a
                href={c.url}

                target="_blank"

                rel="noopener noreferrer"

                className="block"
              >
                <div className="aspect-video relative bg-black">
                  <Image
                    src={c.thumbnailUrl || ""}

                    alt={c.title}

                    fill

                    className="object-cover group-hover:scale-105 transition-transform duration-500"
                  />

                  <div className="absolute bottom-2 right-2 bg-black/80 text-white text-xs px-1.5 py-0.5 rounded font-mono">
                    {Math.round(c.duration)}s
                  </div>
                </div>

                <div className="p-4">
                  <h3
                    className="font-medium text-sm line-clamp-2 h-10 mb-2 theme-text-primary group-hover:text-purple-500 transition-colors"

                    title={c.title}
                  >
                    {c.title}
                  </h3>

                  <div className="flex items-center justify-between text-xs theme-text-secondary">
                    <span className="line-clamp-1">{c.creatorName}</span>

                    <span className="flex items-center gap-1 font-medium text-purple-500">
                      👁️ {c.viewCount.toLocaleString()}
                    </span>
                  </div>
                </div>
              </a>
            </div>
          ))
        )}
      </div>

      {/* Pagination */}

      <div className="mt-12 flex justify-center items-center gap-4">
        <button
          disabled={activeTab === "videos" ? videosPage <= 1 : clipsPage <= 1}

          onClick={() =>
            activeTab === "videos" ? setVideosPage((p) => p - 1) : setClipsPage((p) => p - 1)
          }

          className="px-4 py-2 bg-white dark:bg-white/5 border border-gray-200 dark:border-gray-800 theme-text-primary rounded-lg disabled:opacity-50 hover:bg-gray-50 dark:hover:bg-white/10 transition shadow-sm"
        >
          {tv("previous")}
        </button>

        <span className="text-sm font-medium theme-text-secondary">
          {tv("page", {
            page: activeTab === "videos" ? videosPage : clipsPage,
          })}
        </span>

        <button
          disabled={
            activeTab === "videos" ? videosPage >= videosTotalPages : clipsPage >= clipsTotalPages
          }

          onClick={() =>
            activeTab === "videos" ? setVideosPage((p) => p + 1) : setClipsPage((p) => p + 1)
          }

          className="px-4 py-2 bg-white dark:bg-white/5 border border-gray-200 dark:border-gray-800 theme-text-primary rounded-lg disabled:opacity-50 hover:bg-gray-50 dark:hover:bg-white/10 transition shadow-sm"
        >
          {tv("next")}
        </button>
      </div>
    </main>
  );
}
