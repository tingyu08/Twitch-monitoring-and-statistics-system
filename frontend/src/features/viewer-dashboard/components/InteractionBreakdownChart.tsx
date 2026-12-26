"use client";

import { useId } from "react";
import { InteractionBreakdown } from "@/lib/api/viewer";
import { PieChart, Pie, Cell, Tooltip, Legend } from "recharts";
import { InteractionDetailModal, useInteractionDetailModal } from "./InteractionDetailModal";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";

import { useTranslations } from "next-intl";

interface InteractionBreakdownChartProps {
  data: InteractionBreakdown;
  height?: number;
}

export function InteractionBreakdownChart({ data, height = 350 }: InteractionBreakdownChartProps) {
  const t = useTranslations();
  const { isOpen, selectedType, openModal, closeModal } = useInteractionDetailModal();
  const descId = useId();

  const chartData = [
    {
      id: "chat",
      name: t("stats.interactionTypes.chat"),
      value: data.chatMessages,
      color: "#3b82f6",
    },
    {
      id: "sub",
      name: t("stats.interactionTypes.sub"),
      value: data.subscriptions,
      color: "#8b5cf6",
    },
    {
      id: "cheer",
      name: t("stats.interactionTypes.cheer"),
      value: data.cheers,
      color: "#eab308",
    },
    {
      id: "gift",
      name: t("stats.interactionTypes.gift"),
      value: data.giftSubs,
      color: "#f43f5e",
    },
    {
      id: "raid",
      name: t("stats.interactionTypes.raid"),
      value: data.raids,
      color: "#10b981",
    },
  ].filter((d) => d.value > 0);

  if (chartData.length === 0) {
    // ABX：空狀態同有資料卡片高 466，理由見 MessageTrendChart
    return (
      <div className="flex h-[466px] w-full items-center justify-center rounded-xl border border-border bg-card text-card-foreground shadow p-4">
        <p className="text-muted-foreground">{t("stats.noInteractionData")}</p>
      </div>
    );
  }

  const handlePieClick = (sectorData: unknown) => {
    if (
      typeof sectorData === "object" &&
      sectorData !== null &&
      "payload" in sectorData &&
      typeof (sectorData as { payload?: { id?: unknown } }).payload?.id === "string"
    ) {
      openModal((sectorData as { payload: { id: string } }).payload.id);
    }
  };

  return (
    <>
      <div
        className="rounded-xl border border-border bg-card text-card-foreground shadow relative"
        aria-label="Interaction Breakdown Chart"
      >
        <div className="p-6 flex flex-col space-y-1.5">
          <h3 className="font-semibold leading-none tracking-tight">
            {t("stats.interactionParams")}
          </h3>
          <p id={descId} className="text-sm text-muted-foreground">
            {t("stats.clickToView")}
          </p>
        </div>
        {/* AAS：扇區/Legend 點擊無鍵盤入口，補 sr-only 按鈕列（最多 5 類），
            focus-within 時顯示；名稱只用類型名，說明以 describedby 指向既有文案 */}
        <div
          role="group"
          aria-label={t("stats.interactionParams")}
          aria-describedby={descId}
          className="sr-only focus-within:not-sr-only focus-within:absolute focus-within:z-10 focus-within:flex focus-within:gap-2"
        >
          {chartData.map((entry) => (
            <button key={entry.id} type="button" onClick={() => openModal(entry.id)}>
              {entry.name}
            </button>
          ))}
        </div>
        <div className="p-6 pt-0">
          <SafeResponsiveContainer height={height}>
            <PieChart>
              <Pie
                data={chartData}
                cx="50%"
                cy="50%"
                innerRadius={60}
                outerRadius={80}
                paddingAngle={5}
                dataKey="value"
                onClick={handlePieClick}
                style={{ cursor: "pointer" }}
              >
                {chartData.map((entry, index) => (
                  <Cell
                    key={`cell-${index}`}
                    fill={entry.color}
                    stroke={entry.color}
                    className="hover:opacity-80 transition-opacity"
                  />
                ))}
              </Pie>
              <Tooltip
                formatter={(value) => [((value as number) ?? 0).toLocaleString(), t("stats.count")]}
                contentStyle={{
                  borderRadius: "8px",
                  border: "1px solid #e2e8f0",
                }}
                itemStyle={{ color: "#1e293b" }}
              />
              <Legend
                formatter={(value) => (
                  <span className="text-gray-600 dark:text-gray-300">{value}</span>
                )}
                verticalAlign="bottom"
                height={36}
                onClick={(e) => {
                  const id = (e as { payload?: { id?: string } }).payload?.id;
                  if (typeof id === "string") {
                    openModal(id);
                  }
                }}
                wrapperStyle={{ cursor: "pointer" }}
              />
            </PieChart>
          </SafeResponsiveContainer>
        </div>
      </div>

      <InteractionDetailModal
        isOpen={isOpen}
        onClose={closeModal}
        type={selectedType}
        data={data}
      />
    </>
  );
}
