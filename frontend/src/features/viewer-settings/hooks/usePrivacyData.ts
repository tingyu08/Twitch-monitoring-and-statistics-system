"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { viewerApi } from "@/lib/api/viewer";
import { getConsentSettings, getDeletionStatus } from "@/lib/api/privacy";
import type {
  ConsentSettingsResponse,
  DeletionStatusResponse,
  PrivacySettingsResponse,
} from "@/lib/api/privacy";
import type { DataSummary } from "../types";

export interface PrivacyData {
  consentData: ConsentSettingsResponse | null;
  summary: DataSummary | null;
  deletionData: DeletionStatusResponse | null;
  privacySettings: PrivacySettingsResponse | null;
}

/** 單一 privacyQuery 的結果來源，供各 hook 以 dataUpdatedAt/errorUpdatedAt 同步。 */
export interface PrivacyDataSource {
  data: PrivacyData | undefined;
  dataUpdatedAt: number;
  isError: boolean;
  errorUpdatedAt: number;
}

/**
 * 載入設定（改 useQuery；整批 Promise.all
 * 與各項失敗各自 catch 的語意保持遷移前行為，retry:false 不自動重試，
 * staleTime 0 每次掛載重抓）。拆分：維持單一 query，四項一起抓，
 * consent/pause/deletion 由各 hook 自行同步，避免改變停用時機。
 */
export function usePrivacyData(user: unknown, loading: boolean) {
  const [dataSummary, setDataSummary] = useState<DataSummary | null>(null);

  const privacyQuery = useQuery({
    queryKey: [
      "viewer",
      "privacy-data",
      (user as { viewerId?: string; twitchUserId?: string } | null)?.viewerId ??
        (user as { twitchUserId?: string } | null)?.twitchUserId ??
        "anonymous",
    ] as const,
    queryFn: async ({ signal }) => {
      // Parallel fetch of settings, summary, and deletion status
      const [consentData, summary, deletionData, privacySettings] = await Promise.all([
        getConsentSettings(signal).catch(() => null),
        viewerApi.getDataSummary().catch(() => null),
        getDeletionStatus(signal).catch(() => null),
        // Promise.resolve：測試裡 viewerApi 是全 mock，getPrivacySettings
        // 沒設返回值時是 undefined，直接 .catch 會拋 TypeError。
        Promise.resolve(viewerApi.getPrivacySettings()).catch(() => null),
      ]);
      return { consentData, summary, deletionData, privacySettings };
    },
    enabled: !!user && !loading,
    staleTime: 0,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const isLoading = privacyQuery.isPending || privacyQuery.isFetching;

  const privacyData = privacyQuery.data;
  const privacyDataUpdatedAt = privacyQuery.dataUpdatedAt;
  useEffect(() => {
    if (!privacyData) return;
    if (privacyData.summary) {
      setDataSummary(privacyData.summary);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyDataUpdatedAt]);

  // 整批載入拋錯（例如呼叫端同步 throw）：三項都視為未載入
  // （錯誤旗標由各 hook 的 effect 設定，這裡只留 console.error）。
  const privacyErrorUpdatedAt = privacyQuery.errorUpdatedAt;
  useEffect(() => {
    if (!privacyQuery.isError) return;
    console.error("Failed to load privacy data:", privacyQuery.error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyErrorUpdatedAt]);

  const source: PrivacyDataSource = {
    data: privacyQuery.data,
    dataUpdatedAt: privacyQuery.dataUpdatedAt,
    isError: privacyQuery.isError,
    errorUpdatedAt: privacyQuery.errorUpdatedAt,
  };

  const retrySummaryLoad = async () => {
    if (!dataSummary) setDataSummary(await viewerApi.getDataSummary().catch(() => null));
  };

  return { source, dataSummary, isLoading, retrySummaryLoad };
}
