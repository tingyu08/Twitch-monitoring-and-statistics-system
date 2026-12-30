import React, { ReactNode, useContext } from "react";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils/cn";
import type { DashboardLayoutItem } from "@/lib/api/dashboard-layout";
import { CardHandleContext } from "./CardGridFrame";

// 把手是滑鼠拖曳與鍵盤調整的入口，須加 shrink-0：內容比卡片高時
// flex 會先壓縮把手，只剩幾 px 就按不到。
const HANDLE_CLASS =
  "drag-handle h-6 w-full shrink-0 cursor-grab active:cursor-grabbing bg-slate-800 flex justify-center items-center hover:bg-slate-700/50 transition-colors group";

interface DashboardCardWrapperProps extends React.HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  title?: string | undefined;
  className?: string | undefined;
  // react-grid-layout props
  style?: React.CSSProperties | undefined;
  onMouseDown?: React.MouseEventHandler | undefined;
  onMouseUp?: React.MouseEventHandler | undefined;
  onTouchEnd?: React.TouchEventHandler | undefined;
  "data-grid"?: DashboardLayoutItem; // RGL uses this
}

export const DashboardCardWrapper = React.forwardRef<HTMLDivElement, DashboardCardWrapperProps>(
  ({ children, title, className, style, ...props }, ref) => {
    const t = useTranslations("footprint");
    const handle = useContext(CardHandleContext);
    const grip = (
      <div className="w-8 h-1 bg-slate-600 rounded-full group-hover:bg-slate-500 transition-colors" />
    );

    return (
      <div
        ref={ref}
        style={style}
        className={cn(
          "h-full bg-slate-900 border border-slate-700/50 rounded-xl overflow-visible flex flex-col shadow-lg transition-shadow hover:shadow-slate-800/50",
          className
        )}
        {...props}
      >
        {handle ? (
          <button
            type="button"
            aria-label={t("cardHandle", { card: title ?? "" })}
            aria-describedby={handle.helpId}
            onKeyDown={handle.onKeyDown}
            // 滑鼠按下不取得焦點：否則拖完卡片想用方向鍵捲頁，會變成移動卡片
            onMouseDown={(event) => event.preventDefault()}
            className={cn(
              HANDLE_CLASS,
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
            )}
          >
            {grip}
          </button>
        ) : (
          <div className={HANDLE_CLASS}>{grip}</div>
        )}
        <div className="flex-1 px-4 py-2 overflow-visible relative flex flex-col">
          {title && (
            <h3 className="text-slate-400 text-xs font-medium mb-1 uppercase tracking-wider">
              {title}
            </h3>
          )}
          <div className="flex-1 min-h-0">{children}</div>
        </div>
      </div>
    );
  }
);

DashboardCardWrapper.displayName = "DashboardCardWrapper";
