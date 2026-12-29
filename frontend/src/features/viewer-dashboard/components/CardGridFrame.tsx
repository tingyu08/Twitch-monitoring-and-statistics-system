"use client";

import { createContext, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";

import type { DashboardLayoutItem } from "@/lib/api/dashboard-layout";

export const GRID_COLS = 12;
// 與後端佈局 schema 的 h 上限一致，超過會整份存檔失敗。
const MAX_CARD_ROWS = 50;

interface GridStep {
  dx: number;
  dy: number;
}

const ARROW_STEPS: Record<string, GridStep> = {
  ArrowLeft: { dx: -1, dy: 0 },
  ArrowRight: { dx: 1, dy: 0 },
  ArrowUp: { dx: 0, dy: -1 },
  ArrowDown: { dx: 0, dy: 1 },
};

interface CardHandleControls {
  helpId: string;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

// null 表示版面不可調整（手機單欄），把手只是裝飾、不進 Tab 順序。
export const CardHandleContext = createContext<CardHandleControls | null>(null);

function byRowThenColumn(a: DashboardLayoutItem, b: DashboardLayoutItem): number {
  return a.y - b.y || a.x - b.x;
}

function overlaps(a: DashboardLayoutItem, b: DashboardLayoutItem): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * 目標卡片先佔位，重疊的卡片往下讓，再整體往上收合。
 * 收合規則須與格線的 compactType="vertical" 相同，否則格線收到
 * 新版面會再移動一次卡片，播報的位置就不準。
 */
function placeCard(layout: DashboardLayoutItem[], target: DashboardLayoutItem) {
  const placed = [target];
  for (const item of layout.filter(({ i }) => i !== target.i).sort(byRowThenColumn)) {
    const lowered = { ...item };
    let hit = placed.find((other) => overlaps(other, lowered));
    while (hit) {
      lowered.y = hit.y + hit.h;
      hit = placed.find((other) => overlaps(other, lowered));
    }
    placed.push(lowered);
  }

  const settled: DashboardLayoutItem[] = [];
  for (const item of placed.sort(byRowThenColumn)) {
    const raised = { ...item };
    while (
      raised.y > 0 &&
      !settled.some((other) => overlaps(other, { ...raised, y: raised.y - 1 }))
    ) {
      raised.y -= 1;
    }
    settled.push(raised);
  }
  return layout.map((item) => settled.find(({ i }) => i === item.i) ?? item);
}

function moveCard(layout: DashboardLayoutItem[], card: DashboardLayoutItem, { dx, dy }: GridStep) {
  if (dx !== 0) {
    const x = card.x + dx;
    return x >= 0 && x + card.w <= GRID_COLS ? placeCard(layout, { ...card, x }) : null;
  }
  // 只移一列時，收合常把卡片彈回原位（下方卡片比一列高就越不過去），
  // 逐列往外試到位置真的改變，否則按方向鍵毫無反應。
  const bottom = Math.max(...layout.map(({ y, h }) => y + h));
  for (let y = card.y + dy; y >= 0 && y <= bottom; y += dy) {
    const next = placeCard(layout, { ...card, y });
    if (next.find(({ i }) => i === card.i)?.y !== card.y) return next;
  }
  return null;
}

function resizeCard(
  layout: DashboardLayoutItem[],
  card: DashboardLayoutItem,
  { dx, dy }: GridStep
) {
  const w = card.w + dx;
  const h = card.h + dy;
  const maxW = Math.min(card.maxW ?? GRID_COLS, GRID_COLS - card.x);
  const fitsWidth = w >= (card.minW ?? 1) && w <= maxW;
  const fitsHeight = h >= (card.minH ?? 1) && h <= (card.maxH ?? MAX_CARD_ROWS);
  return fitsWidth && fitsHeight ? placeCard(layout, { ...card, w, h }) : null;
}

/** 依方向移動或縮放一張卡片，回傳新版面；已到邊界或尺寸上下限時回傳 null。 */
export function adjustCard(
  layout: DashboardLayoutItem[],
  id: string | undefined,
  step: GridStep,
  resize: boolean
): DashboardLayoutItem[] | null {
  const card = layout.find(({ i }) => i === id);
  if (!card) return null;
  return resize ? resizeCard(layout, card, step) : moveCard(layout, card, step);
}

interface CardGridFrameProps {
  enabled: boolean;
  layout: DashboardLayoutItem[];
  onLayoutChange: (layout: DashboardLayoutItem[]) => void;
  children: ReactNode;
}

/**
 * 格線外框：格線套件只支援滑鼠拖曳，這裡補上鍵盤操作——卡片把手
 * 聚焦後用方向鍵移動、Shift 加方向鍵縮放，結果由 status 播報。
 * 卡片 id 取自格線子元素的 data-card-id。
 */
export function CardGridFrame({ enabled, layout, onLayoutChange, children }: CardGridFrameProps) {
  const t = useTranslations("footprint");
  const helpId = useId();
  const [announcement, setAnnouncement] = useState("");

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const step = ARROW_STEPS[event.key];
    // Alt/Ctrl/Meta 加方向鍵留給瀏覽器（如 Alt+← 上一頁）
    if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
    // 不擋預設行為，方向鍵會同時捲動頁面
    event.preventDefault();

    const id = event.currentTarget.closest<HTMLElement>("[data-card-id]")?.dataset.cardId;
    const next = adjustCard(layout, id, step, event.shiftKey);
    const card = next?.find(({ i }) => i === id);
    if (!next || !card) {
      setAnnouncement(t("cardBlocked"));
      return;
    }
    onLayoutChange(next);
    setAnnouncement(
      t("cardPlaced", { row: card.y + 1, col: card.x + 1, width: card.w, height: card.h })
    );
  };

  return (
    <CardHandleContext.Provider value={enabled ? { helpId, onKeyDown: handleKeyDown } : null}>
      {enabled && (
        <p id={helpId} className="px-1 text-xs theme-text-muted">
          {t("cardHandleHelp")}
        </p>
      )}
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <div id="dashboard-container" className="w-full relative min-h-[500px]">
        {children}
      </div>
    </CardHandleContext.Provider>
  );
}
