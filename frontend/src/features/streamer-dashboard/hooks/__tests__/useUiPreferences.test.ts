import { renderHook, act, waitFor } from "@testing-library/react";
import { __uiPreferencesTestables, useUiPreferences } from "../useUiPreferences";

const STORAGE_KEY = "bmad.streamerDashboard.uiPreferences.v1";

describe("useUiPreferences", () => {
  beforeEach(() => {
    localStorage.clear();
    jest.clearAllMocks();
  });

  it("should load default preferences when storage is empty", async () => {
    const { result } = renderHook(() => useUiPreferences());

    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.preferences).toEqual({
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: true,
      showGameStatsChart: true,
    });
    expect(result.current.visibleCount).toBe(5);
  });

  it("should merge stored preferences and keep defaults for missing fields", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ showSummaryCards: false, showHeatmapChart: false })
    );

    const { result } = renderHook(() => useUiPreferences());

    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    expect(result.current.preferences).toEqual({
      showSummaryCards: false,
      showTimeSeriesChart: true,
      showHeatmapChart: false,
      showSubscriptionChart: true,
      showGameStatsChart: true,
    });
    expect(result.current.visibleCount).toBe(3);
  });

  it("should persist changes when toggling preferences", async () => {
    const setItemSpy = jest.spyOn(Storage.prototype, "setItem");
    const { result } = renderHook(() => useUiPreferences());

    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    act(() => {
      result.current.togglePreference("showSummaryCards");
    });

    await waitFor(() => expect(setItemSpy).toHaveBeenCalled());

    // 完整物件比對（只切一項、其餘不動），再切回 true
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")).toEqual({
        showSummaryCards: false,
        showTimeSeriesChart: true,
        showHeatmapChart: true,
        showSubscriptionChart: true,
        showGameStatsChart: true,
      });
    });
    expect(result.current.visibleCount).toBe(4);

    act(() => {
      result.current.togglePreference("showSummaryCards");
    });

    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")).toEqual({
        showSummaryCards: true,
        showTimeSeriesChart: true,
        showHeatmapChart: true,
        showSubscriptionChart: true,
        showGameStatsChart: true,
      });
    });
    expect(result.current.visibleCount).toBe(5);
  });

  it("should handle localStorage parse error gracefully", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem(STORAGE_KEY, "invalid-json{{{");

    const { result } = renderHook(() => useUiPreferences());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    // Falls back to defaults
    expect(result.current.preferences).toEqual({
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: true,
      showGameStatsChart: true,
    });

    warnSpy.mockRestore();
  });

  it("savePreferences logs warning when localStorage.setItem throws", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const setItemSpy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });

    __uiPreferencesTestables.savePreferences({
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: true,
      showGameStatsChart: true,
    });

    expect(warnSpy).toHaveBeenCalled();
    setItemSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("loadPreferences returns defaults when hasWindow is false", () => {
    const hasWindowSpy = jest.spyOn(__uiPreferencesTestables, "hasWindow").mockReturnValue(false);

    expect(__uiPreferencesTestables.loadPreferences()).toEqual({
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: true,
      showGameStatsChart: true,
    });

    hasWindowSpy.mockRestore();
  });

  it("savePreferences returns early when hasWindow is false", () => {
    const hasWindowSpy = jest.spyOn(__uiPreferencesTestables, "hasWindow").mockReturnValue(false);
    const setItemSpy = jest.spyOn(Storage.prototype, "setItem");

    __uiPreferencesTestables.savePreferences({
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: true,
      showGameStatsChart: true,
    });

    expect(setItemSpy).not.toHaveBeenCalled();
    hasWindowSpy.mockRestore();
  });

  // localStorage 未知舊 key 不多算（原 Object.values 會算進去，
  // 五項全 false 加未知 true 時 visibleCount 變 1、page 空狀態提示消失）
  it("ignores unknown stored keys in visibleCount", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        showSummaryCards: false,
        showTimeSeriesChart: false,
        showHeatmapChart: false,
        showSubscriptionChart: false,
        showGameStatsChart: false,
        removedLegacyPreference: true,
      })
    );
    const { result } = renderHook(() => useUiPreferences());
    await waitFor(() => expect(result.current.isLoaded).toBe(true));
    expect(result.current.visibleCount).toBe(0);
  });
});
