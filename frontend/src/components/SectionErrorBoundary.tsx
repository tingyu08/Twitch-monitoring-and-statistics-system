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
// ACB：render throw 被接住後，原本卡到整頁 reload——channel 頁換
// 範圍/channelId 時資料以 placeholder 保留、區段不卸載，新資料到
// 了錯誤卡還在。resetKeys 讓呼叫端宣告「這些值變了就值得重試」
// （withChartBoundary 的 resetProps 明列 prop 名稱傳入）：新資料
// 到達自動重置 remount 子樹。chunk 類錯誤不重置（remount 只再
// throw 快取 rejection、還會重複回報），維持錯誤卡等 reload。
//
// 不要拿來包整頁或路由子樹：它會攔下 Next 的 redirect/notFound
// 控制流例外。只包 dynamic 圖表/dialog/banner 這類局部區段。
import { Component, type ReactNode } from "react";

import { isChunkLoadError } from "@/lib/chunk-load-error";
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
  /**
   * ACB：這些值（淺比較）變化時，若目前卡在 render 錯誤就自動
   * 重置重試。只放身分穩定的資料參照（如 query data 陣列）：放
   * 每次 render 新產生的物件會變成父層每 render 重試一次。
   */
  resetKeys?: readonly unknown[];
  /**
   * ACF：錯誤卡移到 boundary 外的呼叫端（withChartBoundary）用
   * 這兩個 callback 同步卡片顯示：onError 在 componentDidCatch
   * 呼叫、onRecover 在 reset 成功 commit 後呼叫。reset 後子樹
   * 同步再 throw 時不觸發 onRecover，外部卡 DOM 不動、不重播
   * alert、焦點不掉（卡在 fallback 內時 React 接錯會刪光
   * boundary 子樹重建，ACF 實測 DOM/焦點都換新）。
   */
  onError?: () => void;
  onRecover?: () => void;
  fallback: ReactNode;
  children: ReactNode;
}

interface SectionErrorBoundaryState {
  hasError: boolean;
  // ACB：保留錯誤物件供 chunk 分類；hasError 另存是因為 throw null
  // 之類的非 Error 值也算錯誤、不能只看 error 是否為 null。
  error: unknown;
}

export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  state: SectionErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: unknown): SectionErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error & { digest?: string }): void {
    // React 本身已 console.error 記錄 boundary 接住的錯誤，不重複印；
    // production 回報走既有第一方端點（函式內含 prod-only、去重與上限，
    // chunk 類錯誤跨區段合併去重，見 report-client-error）。
    reportClientError(error, this.props.boundary ?? "locale", this.props.section);
    this.props.onError?.();
  }

  componentDidUpdate(
    prevProps: SectionErrorBoundaryProps,
    prevState: SectionErrorBoundaryState
  ): void {
    // ACF：reset 成功 commit（上一 commit 錯誤、這一 commit 健康）
    // 通知外部收卡。放在下方 early return 之前：resetKeys 此時
    // 通常未變，early return 會擋掉通知。reset 後同步再 throw 的
    // commit prevState/state 皆錯誤，不觸發。
    if (prevState.hasError && !this.state.hasError) {
      this.props.onRecover?.();
    }
    // ACB 三條件：上一 commit 已在錯誤狀態（同 commit 剛出錯不立刻
    // 重置，避免新資料與 throw 同批時 componentDidCatch 重複觸發）、
    // resetKeys 有變、且不是 chunk 錯誤。用 componentDidUpdate 而非
    // getDerivedStateFromProps：後者在 render 期重置，新資料也壞時
    // 錯誤可能越過這層 boundary 冒到整頁。
    if (!prevState.hasError || !this.state.hasError || isChunkLoadError(this.state.error)) {
      return;
    }
    const prevKeys = prevProps.resetKeys;
    const nextKeys = this.props.resetKeys;
    if (!prevKeys || !nextKeys || prevKeys.length !== nextKeys.length) {
      return;
    }
    if (prevKeys.some((key, index) => !Object.is(key, nextKeys[index]))) {
      this.setState({ hasError: false, error: null });
    }
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}
