"use client";

import { omitUndefined } from "@/lib/omit-undefined";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { getStreamSettings, saveStreamSettings } from "@/lib/api/streamer";
import type {
  ChannelSettings,
  GameSearchResult,
  SaveStreamSettingsPayload,
  StreamTemplate,
} from "@/lib/api/streamer";
import type { HttpClientError } from "@/lib/api/httpClient";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";

type Game = GameSearchResult;
type Template = StreamTemplate;

// 後端 Twitch 授權失效回 403 + code TWITCH_REAUTH_REQUIRED。
export function isTwitchReauthRequired(error: unknown): boolean {
  const { status, code } = (error ?? {}) as Partial<HttpClientError>;
  return status === 403 && code === "TWITCH_REAUTH_REQUIRED";
}

const SETTINGS_QUERY_KEY = ["streamer", "settings"] as const;

function toSelectedGame(settings: ChannelSettings): Game | null {
  return settings.gameId ? { id: settings.gameId, name: settings.gameName, boxArtUrl: "" } : null;
}

// 授權失效顯示重新登入提示，其餘依 code/status 在地化。
function formatLoadError(
  error: Error | null,
  t: ReturnType<typeof useTranslations>,
  apiErrorMessage: ReturnType<typeof useApiErrorMessage>
): string | null {
  if (!error) return null;
  return isTwitchReauthRequired(error)
    ? t("reauthRequired")
    : `${t("loadError")} (${apiErrorMessage(error)})`;
}

interface UseStreamSettingsFormOptions {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * 串流設定表單狀態、載入與儲存（自 StreamSettingsEditor 拆出）。
 * 每次開啟只載入並填入一次：loadedSettings 是本次開啟的設定快照，
 * 非 null 表示表單已填入，儲存比對也以它為基準。
 */
export function useStreamSettingsForm({ isOpen, onClose }: UseStreamSettingsFormOptions) {
  const t = useTranslations("streamer.settingsEditor");

  // Form state
  const [title, setTitle] = useState("");
  const [selectedGame, setSelectedGame] = useState<Game | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [gameQuery, setGameQuery] = useState("");
  const [loadedSettings, setLoadedSettings] = useState<ChannelSettings | null>(null);

  // staleTime 0 每次打開都重抓、retry:false 失敗直接顯示錯誤。
  // 填入後停用 query：否則全域 refetchOnReconnect 與 bootstrap
  // 失敗的 invalidateQueries(["streamer"]) 會在編輯中重抓覆寫
  // 未存內容（失敗時還以錯誤畫面換掉表單）；載入失敗時仍啟用，
  // 重連可自動回復，故不設 refetchOnReconnect: false。
  const settingsQuery = useQuery({
    queryKey: SETTINGS_QUERY_KEY,
    queryFn: ({ signal }) => getStreamSettings(signal),
    enabled: isOpen && loadedSettings === null,
    staleTime: 0,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const settings = loadedSettings;
  // 看 fetchStatus 而非 isFetching：離線 paused 時後者為 false。
  const queryIdle = settingsQuery.fetchStatus === "idle";
  const loadError = loadedSettings === null && queryIdle ? settingsQuery.error : null;
  // 表單可見等於已填入：未填入且無錯誤一律載入中，不露空白表單。
  const loading = isOpen && loadedSettings === null && loadError === null;
  const apiErrorMessage = useApiErrorMessage();
  const error = formatLoadError(loadError, t, apiErrorMessage);

  // 關閉時重置：重開首個 render 直接載入中，不閃現舊表單；
  // 載入失敗 settings 為 null 停用儲存，避免空 tags 清空標籤。
  useEffect(() => {
    if (isOpen) return;
    setLoadedSettings(null);
    setTitle("");
    setSelectedGame(null);
    setGameQuery(""); // 清殘字避免未選分類鎖住儲存
    setTags([]);
    setTagInput(""); // 清殘字
  }, [isOpen]);

  // 本次抓取成功且 idle 才填入一次：快取舊值在重抓完成前
  // fetchStatus 非 idle 不誤填，填入後也擋下後續重抓結果。
  const settingsData = settingsQuery.data;
  const settingsStatus = settingsQuery.status;
  useEffect(() => {
    if (!isOpen || loadedSettings !== null || settingsStatus !== "success" || !queryIdle) {
      return;
    }
    if (!settingsData) return;
    setLoadedSettings(settingsData);
    setTitle(settingsData.title || "");
    setSelectedGame(toSelectedGame(settingsData));
    setTags(settingsData.tags || []);
  }, [isOpen, loadedSettings, settingsStatus, queryIdle, settingsData]);

  // 設定載入失敗留 console.error（遷移前行為）
  const settingsErrorUpdatedAt = settingsQuery.errorUpdatedAt;
  useEffect(() => {
    if (settingsQuery.isError) console.error("Failed to load settings:", settingsQuery.error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsErrorUpdatedAt]);

  // Handle tag input
  const handleTagKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && tagInput.trim()) {
      // IME 組字 Enter 不送出
      e.preventDefault();
      if (tags.length >= 10) {
        toast.error(t("tagsHint"));
        return;
      }
      // Twitch tag 只能英數字（後端 schema 同步驗證），
      // 前端先擋，避免儲存時只看到通用錯誤。
      // 接受組合記號（\p{M}，印地/泰文），NFC 後以 code point 數比上限，
      // 與後端 schema 一致。
      const newTag = tagInput.trim().normalize("NFC");
      if (Array.from(newTag).length > 25 || !/^[\p{L}\p{M}\p{N}]+$/u.test(newTag)) {
        toast.error(t("tagsInvalid"));
        return;
      }
      if (!tags.includes(newTag)) {
        setTags([...tags, newTag]);
      }
      setTagInput("");
    }
  };

  const removeTag = (tagToRemove: string) => {
    setTags(tags.filter((tag) => tag !== tagToRemove));
  };

  // 套用模板到表單；settings 載入中回 false 不套用（會被載入完成的
  // 頻道現值覆蓋，卻已跳「已套用」提示，儲存送出的是原設定）。
  const applyTemplate = (template: Template): boolean => {
    if (loading) return false;
    // 舊模板 title 可為 null，語意是「未指定標題」，
    // 保留目前標題不覆寫（設成 "" 會觸發空白標題停用儲存，
    // 設成 null 會讓下面 title.trim() 丟錯）。
    if (template.title) {
      setTitle(template.title);
    }
    // 只要有 gameId 就套用；舊模板缺 gameName 時以 gameId
    // 顯示（儲存只送 id，不受影響），避免分類被靜默清空。
    if (template.gameId) {
      setSelectedGame({
        id: template.gameId,
        name: template.gameName ?? template.gameId,
        boxArtUrl: "", // 模板中可能沒有圖片 URL，這沒關係
      });
    } else {
      setSelectedGame(null);
    }
    setGameQuery("");
    setTags(template.tags || []);
    setTagInput("");
    return true;
  };

  // 後端 title 為 trim 後 min(1)，空白標題會讓整包 400。
  // 只有「有變更且非空」才送 title；使用者把標題清空時停用儲存並提示原因。
  // 建模板時 title 必填，空白一律停用。
  const trimmedTitle = title.trim();
  const isTitleBlank = trimmedTitle.length === 0;
  const isTitleChanged = trimmedTitle !== (settings?.title ?? "").trim();
  const isSaveBlockedByTitle = isTitleBlank && isTitleChanged;
  // 打了字未選分類不可儲存（會誤清 Twitch 分類/存無分類範本）
  const isGameUnselected = !selectedGame && gameQuery.trim().length > 0;
  const isTagPending = tagInput.trim().length > 0; // 打了標籤未按 Enter 不可儲存

  // Save settings
  const saveMutation = useMutation({
    mutationFn: saveStreamSettings,
    onSuccess: () => {
      toast.success(t("saveSuccess"));
      onClose();
    },
    onError: (mutationError) => {
      // Twitch 授權失效時提示重新登入。
      if (isTwitchReauthRequired(mutationError)) {
        toast.error(t("reauthRequired"));
        return;
      }
      // Twitch 上游失敗/限流顯示專屬文案，其餘維持 saveError。
      const code = (mutationError as { code?: unknown } | null)?.code;
      if (code === "TWITCH_UPSTREAM_UNAVAILABLE" || code === "TWITCH_RATE_LIMITED") {
        toast.error(apiErrorMessage(mutationError));
        return;
      }
      toast.error(t("saveError"));
    },
  });
  const saving = saveMutation.isPending;

  const handleSave = () => {
    if (isSaveBlockedByTitle || isGameUnselected || isTagPending || error || !settings) return;
    saveMutation.mutate(
      omitUndefined<SaveStreamSettingsPayload>({
        // 未變更或空白時不送。
        title: isTitleChanged && !isTitleBlank ? trimmedTitle : undefined,
        // 原本有分類、現在清空時送 ""，後端轉給 Twitch
        // 移除分類；原本就沒分類則不送。
        gameId: selectedGame ? selectedGame.id : settings?.gameId ? "" : undefined,
        tags,
      })
    );
  };

  return {
    title,
    setTitle,
    selectedGame,
    setSelectedGame,
    tags,
    tagInput,
    setTagInput,
    gameQuery,
    setGameQuery,
    settings,
    loading,
    error,
    handleTagKeyDown,
    removeTag,
    applyTemplate,
    isTitleBlank,
    isSaveBlockedByTitle,
    isGameUnselected,
    isTagPending,
    saving,
    handleSave,
  };
}
