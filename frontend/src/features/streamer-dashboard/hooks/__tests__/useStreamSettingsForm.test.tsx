/**
 * 舊模板 title/language 可為 null（後端
 * TemplateResponse 為 string | null）。套用 null title 模板不得丟錯，
 * 且 null 語意是「未指定標題」——保留目前標題、不觸發空白標題停用
 * 儲存，儲存時也不送 title。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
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

const currentSettings = {
  title: "Current title",
  gameId: "game-1",
  gameName: "Old Game",
  tags: ["alpha"],
  language: "zh-tw",
};

const updatedSettings = {
  title: "Server title",
  gameId: "game-3",
  gameName: "Server Game",
  tags: ["server"],
  language: "zh-tw",
};

function setup() {
  // 模擬全域 queryClient：staleTime 0 且重連會重抓，否則重連
  // 測試會假綠（本來就不重抓）。
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, refetchOnReconnect: true } },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    ({ open }: { open: boolean }) => useStreamSettingsForm({ isOpen: open, onClose: jest.fn() }),
    { wrapper, initialProps: { open: true } }
  );
  return {
    ...hook,
    client,
    wrapper,
    setOpen: (open: boolean) => hook.rerender({ open }),
  };
}

function addEditedTag(result: ReturnType<typeof setup>["result"]) {
  act(() => {
    result.current.setTagInput("edited");
  });
  act(() => {
    result.current.handleTagKeyDown({
      key: "Enter",
      nativeEvent: { isComposing: false },
      preventDefault: jest.fn(),
    } as unknown as React.KeyboardEvent);
  });
}

function editForm(result: ReturnType<typeof setup>["result"]) {
  act(() => {
    result.current.setTitle("Edited title");
    result.current.setSelectedGame({ id: "game-9", name: "Edited Game", boxArtUrl: "" });
  });
  addEditedTag(result);
}

function expectEditedForm(result: ReturnType<typeof setup>["result"]) {
  expect(result.current.title).toBe("Edited title");
  expect(result.current.selectedGame?.id).toBe("game-9");
  expect(result.current.tags).toEqual(["alpha", "edited"]);
  expect(result.current.loading).toBe(false);
  expect(result.current.error).toBeNull();
}

describe("useStreamSettingsForm", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getStreamSettings as jest.Mock).mockResolvedValue(currentSettings);
    (saveStreamSettings as jest.Mock).mockResolvedValue({ success: true });
  });

  afterEach(() => {
    onlineManager.setOnline(true);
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

  it("編輯中斷線重連不重抓、未存編輯保留", async () => {
    const { result, wrapper } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    editForm(result);

    // probe 用預設選項：它重抓完成才證明重連事件真的觸發了
    // refetch，避免 settings 沒重抓只是事件還沒跑的假綠。
    const probeFn = jest.fn().mockResolvedValue("probe");
    const probe = renderHook(() => useQuery({ queryKey: ["probe"], queryFn: probeFn }), {
      wrapper,
    });
    await waitFor(() => expect(probeFn).toHaveBeenCalledTimes(1));

    act(() => {
      onlineManager.setOnline(false);
    });
    act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(probeFn).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(probe.result.current.isFetching).toBe(false));

    expect(getStreamSettings).toHaveBeenCalledTimes(1);
    expectEditedForm(result);
  });

  it("編輯中 invalidateQueries 不重抓覆寫（bootstrap 失敗路徑）", async () => {
    const { result, client } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    editForm(result);
    (getStreamSettings as jest.Mock).mockResolvedValue(updatedSettings);

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["streamer"] });
    });

    expect(getStreamSettings).toHaveBeenCalledTimes(1);
    expectEditedForm(result);
  });

  it("編輯中 invalidate 且下一次抓取會失敗時，表單不被錯誤畫面換掉", async () => {
    const { result, client } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    editForm(result);
    (getStreamSettings as jest.Mock).mockRejectedValue(new Error("upstream down"));

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["streamer"] });
    });

    expect(getStreamSettings).toHaveBeenCalledTimes(1);
    expectEditedForm(result);
  });

  it("關閉再重開會重抓並填入新值（不是永遠只填一次）", async () => {
    const { result, setOpen } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    editForm(result);

    act(() => setOpen(false));
    (getStreamSettings as jest.Mock).mockResolvedValue(updatedSettings);
    act(() => setOpen(true));

    await waitFor(() => expect(result.current.title).toBe("Server title"));
    expect(result.current.selectedGame?.id).toBe("game-3");
    expect(result.current.tags).toEqual(["server"]);
    expect(getStreamSettings).toHaveBeenCalledTimes(2);
  });

  it("重開時新抓未完成前維持載入中、不以快取舊值填表", async () => {
    const { result, setOpen } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));

    act(() => setOpen(false));
    let resolveFetch: (value: typeof updatedSettings) => void = () => {};
    (getStreamSettings as jest.Mock).mockImplementation(
      () =>
        new Promise<typeof updatedSettings>((resolve) => {
          resolveFetch = resolve;
        })
    );
    act(() => setOpen(true));

    expect(result.current.loading).toBe(true);
    expect(result.current.title).toBe("");
    expect(result.current.settings).toBeNull();

    await act(async () => {
      resolveFetch(updatedSettings);
    });
    await waitFor(() => expect(result.current.title).toBe("Server title"));
    expect(result.current.loading).toBe(false);
  });

  it("離線重開且有快取時維持載入中，重連後填入新值", async () => {
    const { result, setOpen } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));

    act(() => setOpen(false));
    (getStreamSettings as jest.Mock).mockResolvedValue(updatedSettings);
    act(() => {
      onlineManager.setOnline(false);
    });
    act(() => setOpen(true));

    // paused fetch 不可顯示可編輯的空白表單，否則重連續跑的
    // 抓取完成時會蓋掉剛打的字。
    expect(result.current.loading).toBe(true);
    expect(result.current.title).toBe("");
    expect(result.current.error).toBeNull();

    act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(result.current.title).toBe("Server title"));
    expect(result.current.loading).toBe(false);
  });

  it("快取被外部更新後只改 tags 儲存，payload 不含未編輯的 title", async () => {
    const { result, client } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));

    // 儲存比對基準是本次開啟的快照，快取漂移不得讓未動過的
    // title 被判為已變更而以舊值覆寫伺服器。
    act(() => {
      client.setQueryData(["streamer", "settings"], updatedSettings);
    });
    addEditedTag(result);
    act(() => {
      result.current.handleSave();
    });

    await waitFor(() => expect(saveStreamSettings).toHaveBeenCalledTimes(1));
    expect((saveStreamSettings as jest.Mock).mock.calls[0][0]).toEqual({
      title: undefined,
      gameId: "game-1",
      tags: ["alpha", "edited"],
    });
  });

  it("首次載入失敗後重連能自動回復並填入", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      (getStreamSettings as jest.Mock)
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue(currentSettings);
      const { result } = setup();
      await waitFor(() => expect(result.current.error).not.toBeNull());
      expect(result.current.loading).toBe(false);

      act(() => {
        onlineManager.setOnline(false);
      });
      act(() => {
        onlineManager.setOnline(true);
      });

      await waitFor(() => expect(result.current.title).toBe("Current title"));
      expect(result.current.error).toBeNull();
      expect(getStreamSettings).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
    }
  });
});
