/**
 * 第 6 輪審查 HT：HR 回歸測試——圖表 hook 不可設 revalidateIfStale:false，
 * 否則非 30d 區間在 SPA 工作階段內永遠不重驗證。
 */
import { renderHook } from '@testing-library/react';
import useSWR from 'swr';
import {
  useTimeSeriesData,
  useHeatmapData,
  useSubscriptionTrendData,
} from '../useChartData';

jest.mock('swr', () => ({
  __esModule: true,
  default: jest.fn(() => ({ data: undefined, error: undefined, isLoading: false, mutate: jest.fn() })),
}));
jest.mock('@/lib/api/streamer', () => ({
  getStreamerTimeSeries: jest.fn(),
  getStreamerHeatmap: jest.fn(),
  getStreamerSubscriptionTrend: jest.fn(),
}));

const mockUseSWR = useSWR as jest.Mock;

describe('useChartData SWR options (HR)', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['useTimeSeriesData', () => useTimeSeriesData('7d', 'day')],
    ['useHeatmapData', () => useHeatmapData('90d')],
    ['useSubscriptionTrendData', () => useSubscriptionTrendData('7d')],
  ])('%s does not disable stale revalidation', (_name, hook) => {
    renderHook(hook as () => unknown);
    const options = mockUseSWR.mock.calls[0][2];
    expect(options.revalidateIfStale).toBe(true);
    expect(options.dedupingInterval).toBe(30000);
  });
});

describe('bootstrap seeded keys skip mount revalidation (HX)', () => {
  it('seeded key gets revalidateIfStale=false, unseeded stays true', () => {
    const { markBootstrapSeeded } = jest.requireActual('../useChartData') as typeof import('../useChartData');
    markBootstrapSeeded(['/api/streamer/heatmap/30d']);
    renderHook(() => useHeatmapData('30d'));
    expect(mockUseSWR.mock.calls.at(-1)[2].revalidateIfStale).toBe(false);
    renderHook(() => useHeatmapData('7d'));
    expect(mockUseSWR.mock.calls.at(-1)[2].revalidateIfStale).toBe(true);
  });
});
