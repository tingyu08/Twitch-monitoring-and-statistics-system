/**
 * 舊模板 title/language 可為 null（後端
 * TemplateResponse 為 string | null）。套用 null title 模板不得丟錯，
 * 且 null 語意是「未指定標題」——保留目前標題、不觸發空白標題停用
 * 儲存，儲存時也不送 title。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useStreamSettingsForm } from "../useStreamSettingsForm";
import { getStreamSettings, saveStreamSettings } from "@/lib/api/streamer";
import type { StreamTemplate } from "@/lib/api/streamer";

// 帶出 minutes 供限流文案斷言等待時間，其餘只回鍵名
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: { minutes?: number }) =>
    values?.minutes === undefined ? key : `${key}:${values.minutes}`,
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
  const onClose = jest.fn();
  const hook = renderHook(
    ({ open }: { open: boolean }) => useStreamSettingsForm({ isOpen: open, onClose }),
    { wrapper, initialProps: { open: true } }
  );
  return {
    ...hook,
    onClose,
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
    result.current.selectGame({ id: "game-9", name: "Edited Game", boxArtUrl: "" });
  });
  addEditedTag(result);
}

// 比照 GameCategoryField 的 onChange：有已選分類時打字會一併清掉它。
function typeGameQuery(result: ReturnType<typeof setup>["result"], query: string) {
  act(() => {
    result.current.setGameQuery(query);
    if (result.current.selectedGame) result.current.clearSelectedGame();
  });
}

function cancelGameSearch(result: ReturnType<typeof setup>["result"]) {
  act(() => {
    result.current.cancelGameSearch();
  });
}

async function saveAndGetPayload(result: ReturnType<typeof setup>["result"]): Promise<unknown> {
  act(() => {
    result.current.handleSave();
  });
  await waitFor(() => expect(saveStreamSettings).toHaveBeenCalledTimes(1));
  // mutationFn 會收到 React Query 的 context 第二參數，只取第一參數。
  return (saveStreamSettings as jest.Mock).mock.calls[0][0];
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

  it("快取被外部更新後只改 tags 儲存，payload 不含未編輯的 title 與分類", async () => {
    const { result, client } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));

    // 儲存比對基準是本次開啟的快照，快取漂移不得讓未動過的
    // 欄位被判為已變更而以舊值覆寫伺服器。
    act(() => {
      client.setQueryData(["streamer", "settings"], updatedSettings);
    });
    addEditedTag(result);

    // toStrictEqual：未變更的欄位必須整個缺席，不是帶 undefined。
    expect(await saveAndGetPayload(result)).toStrictEqual({ tags: ["alpha", "edited"] });
  });

  it("只改標題時 payload 不帶分類與標籤，不以載入時的舊值蓋掉 Twitch 現值", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    act(() => {
      result.current.setTitle("Edited title");
    });

    expect(await saveAndGetPayload(result)).toStrictEqual({ title: "Edited title" });
  });

  it("只改分類時 payload 只帶分類", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    act(() => {
      result.current.selectGame({ id: "game-9", name: "Edited Game", boxArtUrl: "" });
    });

    expect(await saveAndGetPayload(result)).toStrictEqual({ gameId: "game-9" });
  });

  it("標籤數量相同但內容不同仍算有變更", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.tags).toEqual(["alpha"]));
    act(() => {
      result.current.removeTag("alpha");
    });
    addEditedTag(result);

    expect(await saveAndGetPayload(result)).toStrictEqual({ tags: ["edited"] });
  });

  it("移除全部標籤時送空陣列清空", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.tags).toEqual(["alpha"]));
    act(() => {
      result.current.removeTag("alpha");
    });

    expect(await saveAndGetPayload(result)).toStrictEqual({ tags: [] });
  });

  it("全未變更時儲存不送請求、直接關閉且不顯示儲存成功", async () => {
    const { result, onClose } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));

    // mutation 在 microtask 才呼叫 mutationFn，須用 async act 等它
    // 跑完，否則下方「沒有送出」的斷言恆真。
    await act(async () => {
      result.current.handleSave();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(saveStreamSettings).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  // useApiErrorMessage 的 mock 固定回 "error"，代表顯示依錯誤代碼對應的文案
  it.each([
    [
      "本站限流說明等多久",
      { status: 429, code: "RATE_LIMITED", retryAfterMs: 90_000 },
      "saveRateLimited:2",
    ],
    ["本站限流但讀不到等待時間", { status: 429, code: "RATE_LIMITED" }, "error"],
    [
      "Twitch 限流不套用本站限流文案",
      { status: 429, code: "TWITCH_RATE_LIMITED", retryAfterMs: 30_000 },
      "error",
    ],
    ["Twitch 暫時無法使用", { status: 502, code: "TWITCH_UPSTREAM_UNAVAILABLE" }, "error"],
    [
      "Twitch 拒絕內容時說明要修改",
      { status: 400, code: "TWITCH_CHANNEL_UPDATE_REJECTED" },
      "saveRejected",
    ],
    ["本站驗證失敗不說成 Twitch 拒絕", { status: 400, code: "VALIDATION_ERROR" }, "saveError"],
    ["其他失敗", { status: 500, code: "INTERNAL_ERROR" }, "saveError"],
  ])("儲存失敗：%s", async (_name, failure, expected) => {
    (saveStreamSettings as jest.Mock).mockRejectedValue(Object.assign(new Error("x"), failure));
    const { result, onClose } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    act(() => {
      result.current.setTitle("Edited title");
    });
    act(() => {
      result.current.handleSave();
    });

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(expected);
    // 限流與暫時失敗都不是授權問題，不可引導重新授權
    expect(result.current.reauthRequired).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("儲存遇到授權失效後，關掉重開仍提示重新授權，儲存成功才清掉", async () => {
    (saveStreamSettings as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error("x"), { status: 403, code: "TWITCH_REAUTH_REQUIRED" })
    );
    const { result, setOpen } = setup();
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    expect(result.current.reauthRequired).toBe(false);
    act(() => {
      result.current.setTitle("Edited title");
    });
    act(() => {
      result.current.handleSave();
    });
    await waitFor(() => expect(result.current.reauthRequired).toBe(true));

    act(() => setOpen(false));
    act(() => setOpen(true));
    await waitFor(() => expect(result.current.title).toBe("Current title"));
    expect(result.current.reauthRequired).toBe(true);

    act(() => {
      result.current.setTitle("Edited again");
    });
    act(() => {
      result.current.handleSave();
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("saveSuccess"));
    expect(result.current.reauthRequired).toBe(false);
  });

  it("取消分類搜尋還原打字前的分類，儲存不動 Twitch 分類", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.selectedGame?.id).toBe("game-1"));

    // 先清空再重打：清空那一步就已清掉已選分類，仍要能還原。
    typeGameQuery(result, "");
    typeGameQuery(result, "se");
    expect(result.current.selectedGame).toBeNull();
    expect(result.current.isGameUnselected).toBe(true);

    cancelGameSearch(result);
    expect(result.current.selectedGame?.id).toBe("game-1");
    expect(result.current.gameQuery).toBe("");
    expect(result.current.isGameUnselected).toBe(false);

    act(() => {
      result.current.setTitle("Edited title");
    });
    expect(await saveAndGetPayload(result)).toStrictEqual({ title: "Edited title" });
  });

  it("取消搜尋還原到最近一次的選擇，不是載入時的分類", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.selectedGame?.id).toBe("game-1"));
    typeGameQuery(result, "se");
    act(() => {
      result.current.selectGame({ id: "game-9", name: "Edited Game", boxArtUrl: "" });
    });

    typeGameQuery(result, "ab");
    cancelGameSearch(result);

    expect(result.current.selectedGame?.id).toBe("game-9");
  });

  it("套用無分類模板後取消搜尋維持無分類，不還原到套用前的分類", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.selectedGame?.id).toBe("game-1"));
    typeGameQuery(result, "se");
    act(() => {
      result.current.applyTemplate({ ...nullTitleTemplate, gameId: null, gameName: null });
    });

    typeGameQuery(result, "ab");
    cancelGameSearch(result);

    expect(result.current.selectedGame).toBeNull();
    expect(result.current.gameQuery).toBe("");
  });

  it("重開後取消搜尋不會還原到上次開啟時的分類", async () => {
    const { result, setOpen } = setup();
    await waitFor(() => expect(result.current.selectedGame?.id).toBe("game-1"));
    typeGameQuery(result, "se");

    act(() => setOpen(false));
    (getStreamSettings as jest.Mock).mockResolvedValue({
      ...updatedSettings,
      gameId: "",
      gameName: "",
    });
    act(() => setOpen(true));
    await waitFor(() => expect(result.current.title).toBe("Server title"));

    typeGameQuery(result, "ab");
    cancelGameSearch(result);

    expect(result.current.selectedGame).toBeNull();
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
