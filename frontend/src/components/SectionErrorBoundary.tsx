"use client";

// 第 6 輪審查 ABX：局部 error boundary。next/dynamic 只是 React.lazy +
// Suspense、沒有 error boundary，chunk 載入失敗（部署後舊 chunk 404、
// 網路中斷）原本冒泡到 [locale]/error.tsx 整頁掛掉（ConsentBanner 在
// root layout 更會到 global-error 整站掛）。此元件把失敗局部化在該
// 區段，頁面其餘部分照常運作。
//
// 重試只能整頁 reload：React.lazy 的 rejected 狀態快取在模組層的
// lazy 元件上，reset/remount 只會再 throw 同一個快取 error、loader
// 永遠不再呼叫（見 ChartChunkBoundary 的重新整理按鈕）。
//
// 不要拿來包整頁或路由子樹：它會攔下 Next 的 redirect/notFound
// 控制流例外。只包 dynamic 圖表/dialog/banner 這類局部區段。
import { Component, type ReactNode } from "react";

import { reportClientError } from "@/lib/report-client-error";

interface SectionErrorBoundaryProps {
  /** 區段標記，隨錯誤回報上送以辨識是哪個區段失敗 */
  section: string;
  /**
   * 回報用的 boundary 分類：語意是「沒被局部接住時會冒到哪一層」。
   * 圖表在 [locale] 內傳 "locale"（預設），root layout 的
   * ConsentBanner 傳 "global"。不擴後端 enum，避免舊後端 400 遺失回報。
   */
  boundary?: "locale" | "global";
  fallback: ReactNode;
  children: ReactNode;
}

interface SectionErrorBoundaryState {
  hasError: boolean;
}

export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  state: SectionErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): SectionErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error & { digest?: string }): void {
    // React 本身已 console.error 記錄 boundary 接住的錯誤，不重複印；
    // production 回報走既有第一方端點（函式內含 prod-only、去重與上限，
    // chunk 類錯誤跨區段合併去重，見 report-client-error）。
    reportClientError(error, this.props.boundary ?? "locale", this.props.section);
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}
