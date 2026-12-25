/**
 * 第 6 輪審查 WE（TYP-2）：舊模板 title/language 可為 null（後端
 * TemplateResponse 為 string | null）。套用 null title 模板不得丟錯，
 * 且 null 語意是「未指定標題」——保留目前標題、不觸發空白標題停用
 * 儲存，儲存時也不送 title。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useStreamSettingsForm } from "../useStreamSettingsForm";
import { getStreamSettings, saveStreamSettings } from "@/lib/api/streamer";
import type { StreamTemplate } from "@/lib/api/streamer";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("@/hooks/useApiErrorMessage", () => ({
  useApiErrorMessage: () => () => "error",
}));

jest.mock("@/lib/api/streamer", () => ({
  getStreamSettings: jest.fn(),
  saveStreamSettings: jest.fn(),
}));

const nullTitleTemplate: StreamTemplate = {
  id: "tpl-old",
  templateName: "Old",
  title: null,
  gameId: "game-2",
  gameName: "Template Game",
  tags: ["focus"],
  language: null,
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2025-01-01T00:00:00.000Z",
};

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useStreamSettingsForm({ isOpen: true, onClose: jest.fn() }), {
    wrapper,
  });
}

describe("useStreamSettingsForm applyTemplate (WE/TYP-2)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getStreamSettings as jest.Mock).mockResolvedValue({
      title: "Current title",
      gameId: "game-1",
      gameName: "Old Game",
      tags: ["alpha"],
      language: "zh-tw",
    });
    (saveStreamSettings as jest.Mock).mockResolvedValue({ success: true });
  });

  it("套用 null title 模板不丟錯、保留目前標題且可儲存", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));

    let applied = false;
    act(() => {
      applied = result.current.applyTemplate(nullTitleTemplate);
    });

    expect(applied).toBe(true);
    expect(result.current.title).toBe("Current title");
    expect(result.current.isTitleBlank).toBe(false);
    expect(result.current.isSaveBlockedByTitle).toBe(false);
    expect(result.current.selectedGame?.id).toBe("game-2");
    expect(result.current.tags).toEqual(["focus"]);

    act(() => {
      result.current.handleSave();
    });
    await waitFor(() => expect(saveStreamSettings).toHaveBeenCalledTimes(1));
    // 標題未變更，payload 不含 title（undefined 會被 JSON 省略）。
    // mutationFn 會收到 React Query 的 context 第二參數，只驗第一參數。
    expect((saveStreamSettings as jest.Mock).mock.calls[0][0]).toEqual({
      title: undefined,
      gameId: "game-2",
      tags: ["focus"],
    });
  });

  it("套用有 title 的模板照常覆寫標題", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));

    act(() => {
      result.current.applyTemplate({ ...nullTitleTemplate, title: "Template title" });
    });

    expect(result.current.title).toBe("Template title");
  });
});
