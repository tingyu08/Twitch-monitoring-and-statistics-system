"use client";

import { omitUndefined } from "@/lib/omit-undefined";
import { useCallback, useEffect, useState } from "react";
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
import { reauthToastOptions } from "@/lib/reauth-toast";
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

// 分類與標籤比照標題，和載入快照相同就回 undefined 不送：編輯期間
// Twitch 上的值可能已被別人改過，送出快照舊值會把它蓋回去。
function changedGameId(settings: ChannelSettings, selectedGame: Game | null): string | undefined {
  // "" 代表沒有分類；原本有、現在清空時送 ""，後端轉給 Twitch 移除。
  const gameId = selectedGame?.id ?? "";
  return gameId === (settings.gameId || "") ? undefined : gameId;
}

function changedTags(settings: ChannelSettings, tags: string[]): string[] | undefined {
  const loadedTags = settings.tags || [];
  const isSame = tags.length === loadedTags.length && tags.every((tag, i) => tag === loadedTags[i]);
  return isSame ? undefined : tags;
}

/**
 * 分類欄位狀態。開始打字就會清掉已選分類，gameBeforeSearch 記住清掉
 * 的那個，取消搜尋時還原；否則欄位停在空白，儲存會被當成要移除
 * Twitch 分類。selectGame（選取、套用模板、載入、重置）會清掉記錄，
 * 之後取消搜尋不會還原到更早的分類。
 */
function useGameSelection() {
  const [selectedGame, setSelectedGame] = useState<Game | null>(null);
  const [gameQuery, setGameQuery] = useState("");
  const [gameBeforeSearch, setGameBeforeSearch] = useState<Game | null>(null);

  const selectGame = useCallback((game: Game | null) => {
    setSelectedGame(game);
    setGameQuery(""); // 清殘字避免未選分類鎖住儲存
    setGameBeforeSearch(null);
  }, []);
  const clearSelectedGame = () => {
    setGameBeforeSearch(selectedGame);
    setSelectedGame(null);
  };
  const cancelGameSearch = () => selectGame(gameBeforeSearch);

  return {
    selectedGame,
    gameQuery,
    setGameQuery,
    selectGame,
    clearSelectedGame,
    cancelGameSearch,
  };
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

// 限流、Twitch 拒絕內容與 Twitch 上游失敗要說明原因，其餘維持 saveError。
// 本站限流的時間窗最長 15 分鐘，期間重試只會繼續失敗，所以說明等多久；
// 讀不到 Retry-After 時退回一般限流文案。Twitch 自己的限流有專屬文案，
// 不套用本站的說法。Twitch 拒絕內容時原樣重試必定再失敗，要說明須修改。
function formatSaveError(
  error: unknown,
  t: ReturnType<typeof useTranslations>,
  apiErrorMessage: ReturnType<typeof useApiErrorMessage>
): string {
  const { status, code, retryAfterMs } = (error ?? {}) as Partial<HttpClientError>;
  const minutes = Math.ceil((retryAfterMs ?? 0) / 60_000);
  if (status === 429 && code !== "TWITCH_RATE_LIMITED" && minutes > 0) {
    return t("saveRateLimited", { minutes });
  }
  if (code === "TWITCH_CHANNEL_UPDATE_REJECTED") return t("saveRejected");
  return status === 429 || code === "TWITCH_UPSTREAM_UNAVAILABLE"
    ? apiErrorMessage(error)
    : t("saveError");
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
  const tStreamer = useTranslations("streamer");

  // Form state
  const [title, setTitle] = useState("");
  const gameSelection = useGameSelection();
  const { selectedGame, gameQuery, selectGame } = gameSelection;
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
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
    selectGame(null);
    setTags([]);
    setTagInput(""); // 清殘字
  }, [isOpen, selectGame]);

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
    selectGame(toSelectedGame(settingsData));
    setTags(settingsData.tags || []);
  }, [isOpen, loadedSettings, settingsStatus, queryIdle, settingsData, selectGame]);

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
      selectGame({
        id: template.gameId,
        name: template.gameName ?? template.gameId,
        boxArtUrl: "", // 模板中可能沒有圖片 URL，這沒關係
      });
    } else {
      selectGame(null);
    }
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
      if (isTwitchReauthRequired(mutationError)) {
        toast.error(t("reauthRequired"), reauthToastOptions(tStreamer("reauthorizeButton")));
        return;
      }
      toast.error(formatSaveError(mutationError, t, apiErrorMessage));
    },
  });
  const saving = saveMutation.isPending;
  // 載入或儲存遇到授權失效時，對話框內也要有重新授權按鈕：Tab 鎖在
  // 對話框內，鍵盤按不到 toast 上的按鈕。授權不會自己恢復，關掉重開
  // 仍顯示，到下次儲存才清掉。
  const reauthRequired = isTwitchReauthRequired(
    loadedSettings === null ? loadError : saveMutation.error
  );

  const handleSave = () => {
    if (isSaveBlockedByTitle || isGameUnselected || isTagPending || error || !settings) return;
    const payload = omitUndefined<SaveStreamSettingsPayload>({
      // 未變更或空白時不送。
      title: isTitleChanged && !isTitleBlank ? trimmedTitle : undefined,
      gameId: changedGameId(settings, selectedGame),
      tags: changedTags(settings, tags),
    });
    // 全未變更時沒有東西要存，後端也以 400 拒收空 body；直接關閉，
    // 不顯示儲存成功。
    if (Object.keys(payload).length === 0) {
      onClose();
      return;
    }
    saveMutation.mutate(payload);
  };

  return {
    title,
    setTitle,
    ...gameSelection,
    tags,
    tagInput,
    setTagInput,
    settings,
    loading,
    error,
    reauthRequired,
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
