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

import { StreamerAuthGate } from "../StreamerAuthGate";
import { claimAlertSlot } from "@/lib/alertSlot";
import { ClipCards } from "./ClipCards";
import { VideoCards } from "./VideoCards";
import { VideosPagination } from "./VideosPagination";

// ACQ：內容抽成 VideosContent 由 StreamerAuthGate 包住，auth 確認
// 是 streamer 前不掛載不抓（資料存 useState，ACL invalidate 清不到
// 舊身分清單，見 gate 註解）。
function VideosContent() {
  const t = useTranslations("streamer");

  const tv = useTranslations("streamer.pages.videos");

  const locale = useLocale();
  const [activeTab, setActiveTab] = useState<"videos" | "clips">("videos");

  // Videos State

  const [videos, setVideos] = useState<StreamerVideo[]>([]);

  const [videosPage, setVideosPage] = useState(1);

  const [videosTotalPages, setVideosTotalPages] = useState(1);

  // ACQ：初值 true。掛載後 effect 必定開始抓，false 會讓首幀先閃
  // 「沒有影片」再變載入中（與 footprint 無資料閃爍同類）。
  const [loadingVideos, setLoadingVideos] = useState(true);

  // Clips State

  const [clips, setClips] = useState<StreamerClip[]>([]);

  const [clipsPage, setClipsPage] = useState(1);

  const [clipsTotalPages, setClipsTotalPages] = useState(1);

  const [loadingClips, setLoadingClips] = useState(true);

  // VB：載入失敗與「沒有內容」分開顯示，失敗保留原清單並提供重試
  // ACT：error 改失敗計數（0=無錯誤），banner 文字 span 以計數
  // 為 key，重試再失敗重掛重播（見下方 banner）。
  const [videosError, setVideosError] = useState(0);
  const [clipsError, setClipsError] = useState(0);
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

          setVideosError(0);
        })

        .catch((error: unknown) => {
          if (cancelled) return;

          handleError(error);

          setVideosError((n) => n + 1);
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

          setClipsError(0);
        })

        .catch((error: unknown) => {
          if (cancelled) return;

          handleError(error);

          setClipsError((n) => n + 1);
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
    // ACT：切 tab 必重抓，先清目標 tab 舊錯誤，否則 banner 在
    // 重抓未完成時就播舊錯誤（成功誤播、失敗連播兩次）。同
    // tab 不清：第 1 頁時不重抓，清了變假空狀態。
    if (tab !== activeTab) (tab === "videos" ? setVideosError : setClipsError)(0);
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

          className="inline-flex items-center gap-2 text-gray-600 hover:text-purple-600 dark:text-gray-300 dark:hover:text-purple-300 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />

          <span className="font-medium">{t("backToDashboard")}</span>
        </Link>
      </div>

      <div className="mb-8 space-y-2">
        <h1 className="text-3xl font-bold theme-text-gradient">{t("videosLibrary")}</h1>

        <p className="theme-text-secondary text-lg">{t("videosLibraryDesc")}</p>
      </div>

      {/* Tabs（AAG：aria-pressed 表選取狀態） */}
      <div className="flex bg-gray-100 dark:bg-white/5 rounded-xl p-1 mb-8 w-fit">
        {(
          [
            ["videos", "latestVods"],
            ["clips", "topClips"],
          ] as const
        ).map(([tab, labelKey]) => (
          <button
            key={tab}
            aria-pressed={activeTab === tab}
            className={`px-6 py-2.5 rounded-lg font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] ${
              activeTab === tab
                ? "bg-white dark:bg-purple-600 text-purple-600 dark:text-white shadow-sm"
                : "text-gray-600 dark:text-gray-300 hover:text-gray-700 dark:hover:text-white"
            }`}
            onClick={() => handleTabChange(tab)}
          >
            {tv(labelKey)}
          </button>
        ))}
      </div>

      {(activeTab === "videos" ? videosError : clipsError) > 0 && (
        <div className="mb-6 flex items-center gap-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          {/* ACT：一般 claim 播報；key+ref 放內層文字 span，
              失敗計數遞增時只重掛文字重播，不重掛外層 div
              毀掉使用者剛按的重試鈕焦點。 */}
          <span key={activeTab === "videos" ? videosError : clipsError} ref={claimAlertSlot}>
            {tv("loadFailed")}
          </span>
          <button
            type="button"
            onClick={() => setRetryNonce((n) => n + 1)}
            className="rounded-lg bg-white px-3 py-1 text-sm font-medium shadow-sm dark:bg-white/10"
          >
            {tv("retry")}
          </button>
        </div>
      )}

      {/* Content（AAQ：卡片抽 VideoCards/ClipCards，grid 容器留此） */}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        {activeTab === "videos" ? (
          <VideoCards
            videos={videos}
            loading={loadingVideos}
            hasError={videosError > 0}
            locale={locale}
          />
        ) : (
          <ClipCards clips={clips} loading={loadingClips} hasError={clipsError > 0} />
        )}
      </div>

      {/* Pagination（AAQ 抽 VideosPagination） */}

      <VideosPagination
        page={activeTab === "videos" ? videosPage : clipsPage}
        totalPages={activeTab === "videos" ? videosTotalPages : clipsTotalPages}
        onPrevious={() =>
          activeTab === "videos" ? setVideosPage((p) => p - 1) : setClipsPage((p) => p - 1)
        }
        onNext={() =>
          activeTab === "videos" ? setVideosPage((p) => p + 1) : setClipsPage((p) => p + 1)
        }
      />
    </main>
  );
}

export default function VideosPage() {
  return (
    <StreamerAuthGate>
      <VideosContent />
    </StreamerAuthGate>
  );
}
