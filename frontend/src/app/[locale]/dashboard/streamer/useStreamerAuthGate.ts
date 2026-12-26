"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { isStreamer, type StreamerInfo } from "@/lib/api/auth";
import { useAuthSession } from "@/features/auth/AuthContext";
import { authLogger } from "@/lib/logger";

// 第 6 輪審查 AAL：自 streamer/page.tsx 抽出，狀態與 effect 逐字搬移。
export function useStreamerAuthGate(t: (key: string) => string) {
  const [user, setUser] = useState<StreamerInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const router = useRouter();
  const { logout, user: authUser, loading: authLoading, authUnknown } = useAuthSession();

  useEffect(() => {
    if (authLoading) {
      setLoading(true);
      return;
    }

    if (!authUser) {
      if (authUnknown) return;
      setError(t("dashboardFetchFailed"));
      setLoading(false);
      // ACQ：gate 重用到 revenue/videos，導頁計時器補 cleanup，
      // 1.5 秒內離開頁面不再被導回首頁。
      const timer = setTimeout(() => router.push("/"), 1500);
      return () => clearTimeout(timer);
    }

    if (isStreamer(authUser)) {
      setUser(authUser as StreamerInfo);
      setError("");
      setLoading(false);
      return;
    }

    authLogger.warn("Dashboard role mismatch", {
      userId: "viewerId" in authUser ? authUser.viewerId : null,
    });
    setError(t("dashboardNotStreamer"));
    setLoading(false);
    const timer = setTimeout(() => router.push("/"), 1500);
    return () => clearTimeout(timer);
  }, [authLoading, authUser, authUnknown, router, t]);

  // ACW：authUnknown 一併回傳，主頁/wrapper 共用同一來源顯示重試文案
  return { user, loading, error, logout, authUnknown };
}
