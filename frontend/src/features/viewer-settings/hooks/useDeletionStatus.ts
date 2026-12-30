"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useMutation } from "@tanstack/react-query";
import { cancelDeletion, deleteAccount, getDeletionStatus } from "@/lib/api/privacy";
import { scheduleMessageClear } from "../settingsMessage";
import type { DeletionStatus, SetSettingsMessage, SettingsMessage } from "../types";
import type { PrivacyDataSource } from "./usePrivacyData";

/**
 * 刪除帳號狀態、請求與撤銷（自 page.tsx 拆出）。
 * 初始狀態由 usePrivacyData 的單一 query 結果同步；操作後以
 * refreshDeletionStatus 對齊伺服器狀態，語意與拆分前相同。
 */
export function useDeletionStatus(source: PrivacyDataSource, setMessage: SetSettingsMessage) {
  const t = useTranslations();
  const [deletionStatusError, setDeletionStatusError] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  // 刪帳/撤銷送出中停用按鈕，防連點造成狀態與畫面相反
  const [deletionActionInFlight, setDeletionActionInFlight] = useState(false);
  // 刪除/撤銷共用 ref 防重入第二層（第一層是按鈕 aria-disabled+
  // guard）；state guard 擋不住同 tick 連點，refresh 後才放開。
  const deletionActionRef = useRef(false);
  const [deletionStatus, setDeletionStatus] = useState<DeletionStatus | null>(null);

  const privacyData = source.data;
  const privacyDataUpdatedAt = source.dataUpdatedAt;
  useEffect(() => {
    if (!privacyData) return;
    const { deletionData } = privacyData;
    if (deletionData && typeof deletionData.hasPendingDeletion === "boolean") {
      setDeletionStatus(deletionData);
      setDeletionStatusError(false);
    } else {
      setDeletionStatusError(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyDataUpdatedAt]);

  // 整批載入拋錯：deletion-status 視為未載入。
  const privacyErrorUpdatedAt = source.errorUpdatedAt;
  useEffect(() => {
    if (!source.isError) return;
    setDeletionStatusError(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [privacyErrorUpdatedAt]);

  const deleteAccountMutation = useMutation({ mutationFn: deleteAccount });
  const cancelDeletionMutation = useMutation({ mutationFn: cancelDeletion });

  // 以伺服器 deletion-status 對齊畫面（成功與失敗都重抓，
  // 連點或他分頁已操作時 400 不再讓橫幅與實際狀態相反）
  const refreshDeletionStatus = async () => {
    const deletionData = await getDeletionStatus().catch(() => null);
    if (deletionData && typeof deletionData.hasPendingDeletion === "boolean") {
      setDeletionStatus(deletionData);
      setDeletionStatusError(false);
      return deletionData;
    }
    setDeletionStatusError(true);
    return null;
  };

  const retryDeletionLoad = async () => {
    if (deletionStatusError) await refreshDeletionStatus();
  };

  // 請求刪除帳號
  const handleDeleteAccount = async () => {
    if (deletionActionRef.current) return;
    deletionActionRef.current = true;
    setDeletionActionInFlight(true);
    let message: SettingsMessage | null = null;
    try {
      await deleteAccountMutation.mutateAsync();
      setShowDeleteModal(false);
      message = {
        type: "success",
        text: t("settings.dataManagement.deleteRequested"),
      };
      setMessage(message);
    } catch (error) {
      // 失敗時對話框維持開啟，訊息標 scope 進對話框內顯示/播報。
      message = {
        type: "error",
        text: t("settings.dataManagement.deleteRequestFailed"),
        scope: "deleteDialog",
      };
      setMessage(message);
    } finally {
      await refreshDeletionStatus();
      deletionActionRef.current = false;
      setDeletionActionInFlight(false);
    }
    // timer 維持 refresh 後才起算：refresh 慢時成功訊息不能先消失。
    if (message) scheduleMessageClear(setMessage, message, 5000);
  };

  // 撤銷刪除請求
  const handleCancelDeletion = async () => {
    if (deletionActionRef.current) return;
    deletionActionRef.current = true;
    setDeletionActionInFlight(true);
    let message: SettingsMessage | null = null;
    try {
      await cancelDeletionMutation.mutateAsync();
      message = { type: "success", text: t("settings.dataManagement.deletionCancelled") };
      setMessage(message);
    } catch (error) {
      message = { type: "error", text: t("settings.dataManagement.cancelDeletionFailed") };
      setMessage(message);
    } finally {
      await refreshDeletionStatus();
      deletionActionRef.current = false;
      setDeletionActionInFlight(false);
    }
    if (message) scheduleMessageClear(setMessage, message, 3000);
  };

  return {
    deletionStatus,
    deletionStatusError,
    showDeleteModal,
    setShowDeleteModal,
    deletionActionInFlight,
    handleDeleteAccount,
    handleCancelDeletion,
    retryDeletionLoad,
  };
}
