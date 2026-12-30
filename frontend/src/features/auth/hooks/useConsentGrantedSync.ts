"use client";

import { useEffect, type Dispatch, type SetStateAction } from "react";

import type { UserInfo } from "@/lib/api/auth";
import { CONSENT_GRANTED_EVENT } from "@/lib/consent-event";

/**
 * 同意完成後不會重抓身分資料，user.consentedAt 會停在 null，讀它的
 * 畫面（觀眾首頁空清單、設定頁同意日期）會繼續當成尚未同意，所以就地
 * 補上時間；伺服器記錄的時刻以下次載入為準。
 */
export function useConsentGrantedSync(setUser: Dispatch<SetStateAction<UserInfo | null>>) {
  useEffect(() => {
    const onGranted = () => {
      setUser((current) =>
        current && !current.consentedAt
          ? { ...current, consentedAt: new Date().toISOString() }
          : current
      );
    };
    window.addEventListener(CONSENT_GRANTED_EVENT, onGranted);
    return () => window.removeEventListener(CONSENT_GRANTED_EVENT, onGranted);
  }, [setUser]);
}
