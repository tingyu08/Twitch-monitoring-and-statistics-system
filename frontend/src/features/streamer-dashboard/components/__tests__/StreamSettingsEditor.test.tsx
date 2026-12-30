import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// 元件改 useQuery/useMutation，render 需
// QueryClientProvider（每次 render 新 client，避免快取跨測試外洩；
// rerender 沿用同一 client，驗證關閉再打開的重抓行為）。
function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}
import userEvent from "@testing-library/user-event";
import { __resetSessionRefreshForTesting } from "@/lib/api/httpClient";
import { StreamSettingsEditor } from "../StreamSettingsEditor";

const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockGetApiUrl = jest.fn((path: string) => `http://api.test${path}`);
// 可切換 namespace 感知 mock。預設只回 key（既有
// 斷言不動）；開啟後回 `${namespace}.${key}`，子元件 namespace 寫錯
// 或與 common 對調時逐元素斷言會抓到。
let mockNamespacedTranslations = false;

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    mockNamespacedTranslations ? `${namespace}.${key}` : key,
}));

afterEach(() => {
  mockNamespacedTranslations = false;
});

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    // eslint-disable-next-line @next/next/no-img-element -- 測試 mock next/image 本體
    <img {...props} alt={props.alt || ""} />
  ),
}));

jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

jest.mock("@/lib/api/getApiUrl", () => ({
  getApiUrl: (path: string) => mockGetApiUrl(path),
}));

const mockStartLoginRedirect = jest.fn();
jest.mock("@/lib/api/auth", () => ({
  startLoginRedirect: (...args: unknown[]) => mockStartLoginRedirect(...args),
}));

describe("StreamSettingsEditor", () => {
  const mockOnClose = jest.fn();
  const originalConfirm = window.confirm;

  beforeEach(() => {
    jest.clearAllMocks();
    // fetchWithRefresh 的模組層級 refresh 狀態（10 秒內成功免重打）跨測試外洩
    __resetSessionRefreshForTesting();
    window.confirm = jest.fn(() => true);

    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (url.endsWith("/api/streamer/settings") && !init?.method) {
        return createJsonResponse({
          title: "Current title",
          gameId: "game-1",
          gameName: "Old Game",
          tags: ["alpha"],
          language: "zh-tw",
        });
      }

      if (url.endsWith("/api/streamer/templates") && !init?.method) {
        return createJsonResponse([
          {
            id: "tpl-1",
            templateName: "Starter",
            title: "Template title",
            gameId: "game-2",
            gameName: "Template Game",
            tags: ["focus", "chatting"],
            language: "zh-tw",
          },
        ]);
      }

      if (url.includes("/api/streamer/games/search")) {
        return createJsonResponse([
          { id: "game-3", name: "Search Result", boxArtUrl: "https://example.com/game.jpg" },
        ]);
      }

      if (url.endsWith("/api/streamer/settings") && init?.method === "POST") {
        return createJsonResponse({ success: true });
      }

      if (url.endsWith("/api/streamer/templates") && init?.method === "POST") {
        return createJsonResponse({ success: true });
      }

      if (url.includes("/api/streamer/templates/") && init?.method === "DELETE") {
        return createJsonResponse({ success: true });
      }

      return createJsonResponse({});
    }) as jest.Mock;
  });

  afterAll(() => {
    window.confirm = originalConfirm;
  });

  it("returns null when closed", () => {
    const { container } = render(<StreamSettingsEditor isOpen={false} onClose={mockOnClose} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("loads settings and templates on open", async () => {
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    expect(await screen.findByDisplayValue("Current title")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Old Game")).toBeInTheDocument();
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Starter" })).toBeInTheDocument();
  });

  it("shows a fetch error when settings request fails", async () => {
    (global.fetch as jest.Mock).mockImplementationOnce(() =>
      Promise.resolve({
        ok: false,
        status: 500,
        statusText: "Broken",
        json: async () => ({ error: "Backend exploded" }),
      })
    );

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    expect(await screen.findByText("loadError (serverError)")).toBeInTheDocument();
    errorSpy.mockRestore();
  });

  it("renders json-backed fetch errors and loading states", async () => {
    let resolveSettings: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSettings = resolve;
        })
    );

    const { container } = render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    expect(container.querySelector(".animate-spin")).toBeTruthy();

    resolveSettings?.({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => ({ error: "Detailed failure" }),
    });

    expect(await screen.findByText("loadError (badRequest)")).toBeInTheDocument();
  });

  it("covers fallback state initialization and unknown load errors", async () => {
    // settings/templates 查詢並行，mock 依 URL 回正確
    // 形狀；舊寫法靠順序把 [] 餵給 settings、形狀錯誤仍渲染空表單，
    // 守衛上線後該路徑改走 loadError（空表單存檔可能清掉 tags）。
    let firstCall = true;
    (global.fetch as jest.Mock).mockImplementation(async (input: RequestInfo | URL) => {
      if (firstCall) {
        firstCall = false;
        throw {};
      }
      const url = String(input);
      if (url.endsWith("/api/streamer/templates")) {
        return createJsonResponse([]);
      }
      return createJsonResponse({
        title: "",
        gameId: "",
        gameName: "",
        tags: [],
        language: "zh-tw",
      });
    });

    const { rerender } = render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    expect(await screen.findByText("loadError (generic)")).toBeInTheDocument();

    rerender(<StreamSettingsEditor isOpen={false} onClose={mockOnClose} />);
    rerender(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    expect(await screen.findByPlaceholderText("streamTitlePlaceholder")).toHaveValue("");
    expect(screen.getByPlaceholderText("gameCategoryPlaceholder")).toHaveValue("");
    expect(screen.getByText("0/10 tagsHint")).toBeInTheDocument();
  });

  it("searches, edits tags, creates a template, and saves settings", async () => {
    const user = userEvent.setup({ delay: null });
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    await screen.findByDisplayValue("Current title");

    const gameInput = screen.getByPlaceholderText("gameCategoryPlaceholder");
    await user.clear(gameInput);
    await user.type(gameInput, "se");

    expect(await screen.findByRole("button", { name: /Search Result/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Search Result/i }));
    expect(screen.getByDisplayValue("Search Result")).toBeInTheDocument();

    const tagInput = screen.getByPlaceholderText("tagsPlaceholder");
    await user.type(tagInput, "beta{enter}");
    expect(screen.getByText("beta")).toBeInTheDocument();
    await user.click(
      screen
        .getAllByRole("button")
        .find((button) => button.className.includes("hover:text-red-400"))!
    );
    expect(screen.queryByText("alpha")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "saveAsTemplate" }));
    await user.type(screen.getByPlaceholderText("templateNamePlaceholder"), "New Template");
    await user.click(screen.getAllByRole("button", { name: "save" })[1]!);

    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("templateCreateSuccess");
    });
    // 建立模板時要一併送出 gameName。
    const templatePost = (global.fetch as jest.Mock).mock.calls.find(
      ([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
        String(input).endsWith("/api/streamer/templates") && init?.method === "POST"
    );
    expect(JSON.parse(String(templatePost?.[1]?.body))).toMatchObject({
      templateName: "New Template",
      gameId: "game-3",
      gameName: "Search Result",
    });

    await user.clear(screen.getByPlaceholderText("streamTitlePlaceholder"));
    await user.type(screen.getByPlaceholderText("streamTitlePlaceholder"), "Updated title");
    await user.click(screen.getAllByRole("button", { name: "save" })[0]!);

    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("saveSuccess");
      expect(mockOnClose).toHaveBeenCalled();
    });
  }, 15000);

  it("loads and deletes templates and handles save failures", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    await screen.findByDisplayValue("Current title");
    await user.selectOptions(screen.getByRole("combobox"), "tpl-1");
    await waitFor(() => {
      expect(screen.getByDisplayValue("Template title")).toBeInTheDocument();
    });
    expect(mockToastSuccess).toHaveBeenCalledWith("templateLoaded");

    await user.click(screen.getByTitle("manageTemplates"));
    await user.click(screen.getByTitle("deleteTemplate"));
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("templateDeleteSuccess");
    });

    (global.fetch as jest.Mock).mockImplementationOnce(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && init?.method === "POST") {
          return Promise.resolve({ ok: false });
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    await user.click(screen.getAllByRole("button", { name: "save" })[0]!);
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("saveError");
    });
  });

  it("does not search for short queries and supports dialog close actions", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    await screen.findByDisplayValue("Current title");
    const baselineCalls = (global.fetch as jest.Mock).mock.calls.length;

    await user.clear(screen.getByPlaceholderText("gameCategoryPlaceholder"));
    await user.type(screen.getByPlaceholderText("gameCategoryPlaceholder"), "a");

    await new Promise((resolve) => setTimeout(resolve, 350));

    await waitFor(() => {
      expect((global.fetch as jest.Mock).mock.calls.length).toBe(baselineCalls);
    });

    await user.click(screen.getByRole("button", { name: "saveAsTemplate" }));
    expect(screen.getByPlaceholderText("templateNamePlaceholder")).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "cancel" })[1]!);
    expect(screen.queryByPlaceholderText("templateNamePlaceholder")).not.toBeInTheDocument();

    await user.click(screen.getByTitle("manageTemplates"));
    await user.click(screen.getByRole("button", { name: "deleteTemplate Starter" }));
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("templateDeleteSuccess");
    });
  });

  // 舊模板只有 gameId（gameName 為 null）時仍要套用分類。
  it("applies a template game when only gameId is stored", async () => {
    const user = userEvent.setup();
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: [],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return Promise.resolve(
            createJsonResponse([
              {
                id: "tpl-id-only",
                templateName: "Id Only",
                title: "Id Only Title",
                gameId: "game-9",
                gameName: null,
                tags: [],
                language: "zh-tw",
              },
            ])
          );
        }
        return Promise.resolve(createJsonResponse({ success: true }));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    await user.selectOptions(screen.getByRole("combobox"), "tpl-id-only");
    await waitFor(() => {
      expect(screen.getByDisplayValue("Id Only Title")).toBeInTheDocument();
    });
    expect(screen.getByPlaceholderText("gameCategoryPlaceholder")).toHaveValue("game-9");

    await user.click(screen.getAllByRole("button", { name: "save" })[0]!);
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("saveSuccess");
    });
    const settingsPost = (global.fetch as jest.Mock).mock.calls.find(
      ([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
        String(input).endsWith("/api/streamer/settings") && init?.method === "POST"
    );
    expect(JSON.parse(String(settingsPost?.[1]?.body))).toMatchObject({ gameId: "game-9" });
  });

  it("shows tag limit error and loads template without a game", async () => {
    const user = userEvent.setup();
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: ["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return Promise.resolve(
            createJsonResponse([
              {
                id: "tpl-null",
                templateName: "No Game",
                title: "No Game Title",
                gameId: "",
                gameName: "",
                tags: ["solo"],
                language: "zh-tw",
              },
            ])
          );
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    const tagInput = screen.getByPlaceholderText("tagsPlaceholder");
    fireEvent.change(tagInput, { target: { value: "overflow" } });
    fireEvent.keyDown(tagInput, {
      key: "Enter",
      code: "Enter",
      charCode: 13,
      preventDefault: jest.fn(),
    });

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("tagsHint");
    });

    await user.click(screen.getByTitle("manageTemplates"));
    await user.click(screen.getByTitle("loadTemplate"));
    await waitFor(() => {
      expect(screen.getByDisplayValue("No Game Title")).toBeInTheDocument();
      expect(screen.getByPlaceholderText("gameCategoryPlaceholder")).toHaveValue("");
    });
    expect(screen.getByText("solo")).toBeInTheDocument();

    await user.click(screen.getByTitle("manageTemplates"));
    const closeDialogButton = screen
      .getAllByRole("button")
      .find((button) => button.className === "text-gray-400 hover:text-white");
    expect(closeDialogButton).toBeTruthy();
    await user.click(closeDialogButton!);
    expect(screen.queryByText("manageTemplates")).not.toBeInTheDocument();
  });

  it("covers search, save-template, and manage-template loading states", async () => {
    const user = userEvent.setup();
    let resolveSearch: ((value: unknown) => void) | undefined;
    let resolveCreate: ((value: unknown) => void) | undefined;
    let resolveTemplates: ((value: unknown) => void) | undefined;

    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: [],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return new Promise((resolve) => {
            resolveTemplates = resolve;
          });
        }
        if (url.includes("/api/streamer/games/search")) {
          return new Promise((resolve) => {
            resolveSearch = resolve;
          });
        }
        if (url.endsWith("/api/streamer/templates") && init?.method === "POST") {
          return new Promise((resolve) => {
            resolveCreate = resolve;
          });
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    const { container } = render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    await user.clear(screen.getByPlaceholderText("gameCategoryPlaceholder"));
    await user.type(screen.getByPlaceholderText("gameCategoryPlaceholder"), "ab");
    await waitFor(() => expect(resolveSearch).toBeDefined());
    expect(container.querySelectorAll(".animate-spin").length).toBeGreaterThan(0);

    resolveSearch?.(createJsonResponse([{ id: "game-4", name: "Pending Search", boxArtUrl: "" }]));
    // 未選分類停用存範本，先選分類再存
    await user.click(await screen.findByRole("button", { name: /Pending Search/i }));

    await user.click(screen.getByRole("button", { name: "saveAsTemplate" }));
    const saveButtons = screen.getAllByRole("button", { name: "save" });
    expect(saveButtons[1]).toBeDisabled();
    await user.type(screen.getByPlaceholderText("templateNamePlaceholder"), "Pending template");
    await user.click(saveButtons[1]!);
    await waitFor(() => expect(resolveCreate).toBeDefined());
    expect(screen.getAllByRole("button", { name: "save" })[1]).toBeDisabled();
    resolveCreate?.(createJsonResponse({ success: true }));
    resolveTemplates?.(createJsonResponse([]));
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("templateCreateSuccess");
    });
    // 建立成功後 invalidate 模板 query 重抓（resolveTemplates 已指向
    // 重抓的 resolver），resolve 後才結束載入狀態。
    resolveTemplates?.(createJsonResponse([]));

    await user.click(screen.getByTitle("manageTemplates"));
    expect(await screen.findByText("noTemplates")).toBeInTheDocument();
  });

  it("covers template fetch failure and game search failure branches", async () => {
    const user = userEvent.setup();
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: [],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return Promise.reject(new Error("templates down"));
        }
        if (url.includes("/api/streamer/games/search")) {
          return Promise.reject(new Error("search down"));
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");
    // 模板載入失敗要 toast，不可靜默吞掉
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("templateLoadError");
    });
    await user.clear(screen.getByPlaceholderText("gameCategoryPlaceholder"));
    await user.type(screen.getByPlaceholderText("gameCategoryPlaceholder"), "xy");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Pending Search/i })).not.toBeInTheDocument();
    });
  });

  // 管理對話框開著且錯誤區可見時不 toast，由對話框內 alert
  // 唯一播報（原同文案 toast polite + alert assertive 雙播）
  it("suppresses the templates toast while the manage dialog error is visible", async () => {
    const user = userEvent.setup();
    let rejectTemplates: ((error: Error) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: ["alpha"],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return new Promise((_resolve, reject) => {
            rejectTemplates = reject;
          });
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");
    await user.click(screen.getByTitle("manageTemplates"));
    await act(async () => {
      rejectTemplates?.(new Error("templates down"));
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("templateLoadError");
    expect(mockToastError).not.toHaveBeenCalledWith("templateLoadError");
  });

  // 設定載入錯誤原無 role 也無 toast，走 alert 槽位播報
  it("announces the settings load error via the alert slot", async () => {
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.reject(new Error("settings down"));
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return Promise.resolve(createJsonResponse([]));
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/loadError/);
  });

  it("covers false ok fetches, duplicate tags, confirm cancellation, and unknown select option", async () => {
    const user = userEvent.setup();
    let resolveTemplates: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: ["alpha"],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return new Promise((resolve) => {
            resolveTemplates = resolve;
          });
        }
        if (url.includes("/api/streamer/games/search")) {
          return Promise.resolve({ ok: false, json: async () => [] });
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );
    window.confirm = jest.fn(() => false);

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    const tagInput = screen.getByPlaceholderText("tagsPlaceholder");
    fireEvent.change(tagInput, { target: { value: "alpha" } });
    fireEvent.keyDown(tagInput, {
      key: "Enter",
      code: "Enter",
      charCode: 13,
      preventDefault: jest.fn(),
    });
    expect(screen.getAllByText("alpha")).toHaveLength(1);

    // 含組合記號的印地文 tag 可加入，分解形輸入以 NFC 儲存；
    // 長度以 NFC 後 code point 計，超過 25 或含符號則擋下。
    const addTag = (value: string) => {
      fireEvent.change(tagInput, { target: { value } });
      fireEvent.keyDown(tagInput, { key: "Enter", code: "Enter", charCode: 13 });
    };
    addTag("हिंदी");
    expect(screen.getByText("हिंदी")).toBeInTheDocument();
    addTag("Café");
    expect(screen.getByText("Café")).toBeInTheDocument();
    addTag("\u{20000}".repeat(25));
    expect(screen.getByText("\u{20000}".repeat(25))).toBeInTheDocument();
    expect(mockToastError).not.toHaveBeenCalledWith("tagsInvalid");
    addTag("a".repeat(26));
    expect(mockToastError).toHaveBeenCalledWith("tagsInvalid");
    mockToastError.mockClear();
    addTag("tag-with-dash");
    expect(mockToastError).toHaveBeenCalledWith("tagsInvalid");

    await user.clear(screen.getByPlaceholderText("gameCategoryPlaceholder"));
    await user.type(screen.getByPlaceholderText("gameCategoryPlaceholder"), "zz");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /zz/i })).not.toBeInTheDocument();
    });

    await user.click(screen.getByTitle("manageTemplates"));
    expect(screen.queryByText("noTemplates")).not.toBeInTheDocument();
    expect(screen.queryByText("manageTemplates")).toBeInTheDocument();

    resolveTemplates?.(
      createJsonResponse([
        {
          id: "tpl-untagged",
          templateName: "Untyped",
          title: "No Tags",
          gameId: "game-1",
          gameName: "Old Game",
          language: "zh-tw",
        },
      ])
    );

    expect(await screen.findByTitle("deleteTemplate")).toBeInTheDocument();
    await user.click(screen.getByTitle("deleteTemplate"));
    expect(mockToastSuccess).not.toHaveBeenCalledWith("templateDeleteSuccess");

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "missing-template" } });
    expect(screen.getByDisplayValue("Current title")).toBeInTheDocument();
  });

  it("covers non-ok settings and template fetch branches", async () => {
    // 401 會先打 /api/auth/refresh 再重試；refresh 也失敗時
    // 才把原始 401 顯示成 loadError。依 URL 分流 mock，不要用呼叫順序。
    (global.fetch as jest.Mock).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/refresh")) {
        return { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}) };
      }
      if (url.endsWith("/api/streamer/settings")) {
        return { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}) };
      }
      return { ok: false, json: async () => [] };
    });

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    expect(await screen.findByText("loadError (unauthorized)")).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/auth/refresh",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("recovers from a 401 by refreshing the session and retrying (AD)", async () => {
    let settingsCalls = 0;
    (global.fetch as jest.Mock).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/refresh")) {
        return createJsonResponse({ message: "refreshed" });
      }
      if (url.endsWith("/api/streamer/settings")) {
        settingsCalls += 1;
        if (settingsCalls === 1) {
          return { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}) };
        }
        return createJsonResponse({
          title: "Recovered title",
          gameId: "game-1",
          gameName: "Old Game",
          tags: [],
          language: "zh-tw",
        });
      }
      return createJsonResponse([]);
    });

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    expect(await screen.findByDisplayValue("Recovered title")).toBeInTheDocument();
    expect(settingsCalls).toBe(2);
  });

  it("covers non-ok game search responses", async () => {
    jest.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "",
              gameName: "",
              tags: [],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return Promise.resolve(createJsonResponse([]));
        }
        if (url.includes("/api/streamer/games/search")) {
          return Promise.resolve({ ok: false, json: async () => [] });
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");
    await user.clear(screen.getByPlaceholderText("gameCategoryPlaceholder"));
    await user.type(screen.getByPlaceholderText("gameCategoryPlaceholder"), "qq");
    await act(async () => {
      jest.advanceTimersByTime(300);
    });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "http://api.test/api/streamer/games/search?q=qq",
        expect.objectContaining({ credentials: "include" })
      );
      expect(screen.queryByRole("button", { name: /qq/i })).not.toBeInTheDocument();
    });

    jest.useRealTimers();
  });

  it("falls back to an empty tag list when a template has no tags", async () => {
    const user = userEvent.setup();
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "",
              gameName: "",
              tags: ["alpha"],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return Promise.resolve(
            createJsonResponse([
              {
                id: "tpl-no-tags",
                templateName: "No Tags",
                title: "Fallback Tags Title",
                gameId: "",
                gameName: "",
                language: "zh-tw",
              },
            ])
          );
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");
    await user.selectOptions(screen.getByRole("combobox"), "tpl-no-tags");

    await waitFor(() => {
      expect(screen.getByDisplayValue("Fallback Tags Title")).toBeInTheDocument();
      expect(screen.getByText("0/10 tagsHint")).toBeInTheDocument();
    });
  });

  // 模板達上限顯示專屬訊息，名稱輸入限制 80 字。
  it("shows template limit message and caps template name length", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    await screen.findByDisplayValue("Current title");

    (global.fetch as jest.Mock).mockImplementationOnce(() =>
      Promise.resolve({
        ok: false,
        status: 400,
        json: async () => ({ error: "Template limit reached", code: "TEMPLATE_LIMIT_REACHED" }),
      })
    );
    await user.click(screen.getByRole("button", { name: "saveAsTemplate" }));
    const nameInput = screen.getByPlaceholderText("templateNamePlaceholder");
    expect(nameInput).toHaveAttribute("maxLength", "80");
    await user.type(nameInput, "Over Limit");
    await user.click(screen.getAllByRole("button", { name: "save" })[1]!);

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("templateLimitReached");
    });
    expect(mockToastError).not.toHaveBeenCalledWith("templateCreateError");
    // 對話框保留，使用者可改去刪除既有模板。
    expect(screen.getByPlaceholderText("templateNamePlaceholder")).toBeInTheDocument();
  });

  it("shows template create and delete errors", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    await screen.findByDisplayValue("Current title");

    (global.fetch as jest.Mock).mockImplementationOnce(() => Promise.resolve({ ok: false }));
    await user.click(screen.getByRole("button", { name: "saveAsTemplate" }));
    await user.type(screen.getByPlaceholderText("templateNamePlaceholder"), "Broken Template");
    await user.click(screen.getAllByRole("button", { name: "save" })[1]!);

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("templateCreateError");
    });

    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: ["alpha"],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return Promise.resolve(
            createJsonResponse([
              {
                id: "tpl-1",
                templateName: "Starter",
                title: "Template title",
                gameId: "",
                gameName: "",
                tags: [],
                language: "zh-tw",
              },
            ])
          );
        }
        if (url.includes("/api/streamer/templates/") && init?.method === "DELETE") {
          return Promise.resolve({ ok: false });
        }
        return Promise.resolve(createJsonResponse({}));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findAllByDisplayValue("Current title");
    await user.click(screen.getAllByTitle("manageTemplates")[1]!);
    await user.click(screen.getByTitle("deleteTemplate"));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("templateDeleteError");
    });
  });

  // 原本有分類、清空後儲存要送 gameId ""，讓後端移除 Twitch 分類。
  it('sends gameId "" when an existing category is cleared', async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Old Game");

    await user.clear(screen.getByPlaceholderText("gameCategoryPlaceholder"));
    await user.click(screen.getAllByRole("button", { name: "save" })[0]!);

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("saveSuccess"));
    const settingsPost = (global.fetch as jest.Mock).mock.calls.find(
      ([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
        String(input).endsWith("/api/streamer/settings") && init?.method === "POST"
    );
    // 標題與標籤未變更就不送。
    expect(JSON.parse(String(settingsPost?.[1]?.body))).toEqual({ gameId: "" });
  });

  // Esc 若只清搜尋字、不還原分類，欄位變空白且未選分類的防呆解除，
  // 只改標題儲存就會把 Twitch 分類一併移除。
  it.each([
    ["typing over the current category", false],
    ["clearing the field first", true],
  ])("Escape in the game search restores the category after %s", async (_name, clearFirst) => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Old Game");

    const gameInput = screen.getByPlaceholderText("gameCategoryPlaceholder");
    if (clearFirst) await user.clear(gameInput);
    await user.type(gameInput, "se");
    expect(await screen.findByRole("button", { name: /Search Result/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled();

    await user.keyboard("{Escape}");
    expect(gameInput).toHaveValue("Old Game");
    expect(screen.queryByRole("button", { name: /Search Result/i })).not.toBeInTheDocument();
    expect(screen.queryByText("selectGameRequired")).not.toBeInTheDocument();
    expect(mockOnClose).not.toHaveBeenCalled();

    await user.type(screen.getByPlaceholderText("streamTitlePlaceholder"), "!");
    await user.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("saveSuccess"));
    const settingsPost = (global.fetch as jest.Mock).mock.calls.find(
      ([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
        String(input).endsWith("/api/streamer/settings") && init?.method === "POST"
    );
    // 只改了標題：分類與標籤整個不送，Twitch 現值不受影響。
    expect(JSON.parse(String(settingsPost?.[1]?.body))).toEqual({ title: "Current title!" });
  });

  it("closes without a request or success toast when nothing changed", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    await user.click(screen.getByRole("button", { name: "save" }));

    expect(mockOnClose).toHaveBeenCalledTimes(1);
    expect(
      (global.fetch as jest.Mock).mock.calls.some(
        ([, init]: [RequestInfo | URL, RequestInit | undefined]) => init?.method === "POST"
      )
    ).toBe(false);
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it("omits gameId when there was no category to begin with", async () => {
    const user = userEvent.setup();
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "",
              gameName: "",
              tags: [],
              language: "zh",
            })
          );
        }
        if (url.endsWith("/api/streamer/templates") && !init?.method) {
          return Promise.resolve(createJsonResponse([]));
        }
        return Promise.resolve(createJsonResponse({ success: true }));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");
    await user.type(screen.getByPlaceholderText("tagsPlaceholder"), "beta{enter}");
    await user.click(screen.getAllByRole("button", { name: "save" })[0]!);

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("saveSuccess"));
    const settingsPost = (global.fetch as jest.Mock).mock.calls.find(
      ([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
        String(input).endsWith("/api/streamer/settings") && init?.method === "POST"
    );
    expect(JSON.parse(String(settingsPost?.[1]?.body))).toEqual({ tags: ["beta"] });
  });

  // dialog 語意、Esc/焦點行為與控制項標籤
  it("exposes dialog semantics and labelled controls (AAG)", async () => {
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    const dialog = screen.getByRole("dialog", { name: "title" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveFocus();
    expect(screen.getByRole("button", { name: "close" })).toBeInTheDocument();
    expect(screen.getByLabelText("streamTitle")).toHaveValue("Current title");
    expect(screen.getByLabelText("gameCategory")).toHaveValue("Old Game");
    expect(screen.getByLabelText("tags")).toBeInTheDocument();
    expect(screen.getByLabelText("loadTemplate")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "delete alpha" })).toBeInTheDocument();
  });

  it("Escape closes only the nested dialog, then the editor, restoring focus (AAG)", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    const opener = screen.getByRole("button", { name: "saveAsTemplate" });
    await user.click(opener);
    const nested = screen.getByRole("dialog", { name: "saveAsTemplate" });
    expect(nested).toHaveAttribute("aria-modal", "true");
    expect(screen.getByLabelText("templateNamePlaceholder")).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "saveAsTemplate" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "title" })).toBeInTheDocument();
    expect(mockOnClose).not.toHaveBeenCalled();
    expect(opener).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  it("manage dialog names its icon buttons per template and Escape closes only it (AAG)", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    await user.click(screen.getByTitle("manageTemplates"));
    expect(screen.getByRole("dialog", { name: "manageTemplates" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "loadTemplate Starter" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "deleteTemplate Starter" })).toBeInTheDocument();
    // 外層與巢狀各一顆具名關閉鈕
    expect(screen.getAllByRole("button", { name: "close" })).toHaveLength(2);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "manageTemplates" })).not.toBeInTheDocument();
    expect(mockOnClose).not.toHaveBeenCalled();
  });

  // jsdom 不套用 Tailwind，只能鎖 class：按鈕到對話框之間任一層帶隱藏
  // class，沒有 hover 的觸控裝置就看不到按鈕，而刪除沒有其他入口。
  it("keeps the template load and delete buttons visible without hover or focus", async () => {
    const hiddenClass = /(?:^|\s)(?:opacity-0|invisible|hidden|sr-only)(?:\s|$)/;
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    await user.click(screen.getByTitle("manageTemplates"));
    const dialog = screen.getByRole("dialog", { name: "manageTemplates" });
    for (const name of ["loadTemplate Starter", "deleteTemplate Starter"]) {
      let node: HTMLElement | null = screen.getByRole("button", { name });
      while (node && node !== dialog) {
        expect(node.className).not.toMatch(hiddenClass);
        node = node.parentElement;
      }
      expect(node).toBe(dialog);
    }
  });

  it("does not close on Escape while IME composing, and traps Tab (AAG)", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    const titleInput = screen.getByLabelText("streamTitle");
    titleInput.focus();
    fireEvent.keyDown(titleInput, { key: "Escape", isComposing: true });
    expect(mockOnClose).not.toHaveBeenCalled();

    // 焦點在 panel 時 Shift+Tab 循環到最後一個可聚焦元素（儲存鈕），
    // 再 Tab 循環回第一個（模板管理圖示鈕）。
    screen.getByRole("dialog", { name: "title" }).focus();
    await user.tab({ shift: true });
    expect(screen.getAllByRole("button", { name: "save" })[0]).toHaveFocus();
    await user.tab();
    expect(screen.getByTitle("manageTemplates")).toHaveFocus();
  });

  // Header/TemplateLoader/Footer 拆分前特徵測試
  it("uses the settingsEditor/common namespaces for header, loader, and footer (AAZ)", async () => {
    const user = userEvent.setup();
    mockNamespacedTranslations = true;
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    expect(
      screen.getByRole("dialog", { name: "streamer.settingsEditor.title" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "streamer.settingsEditor.title" })
    ).toBeInTheDocument();
    expect(screen.getByTitle("streamer.settingsEditor.manageTemplates")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "common.close" })).toBeInTheDocument();
    expect(screen.getByLabelText("streamer.settingsEditor.loadTemplate")).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "streamer.settingsEditor.loadTemplate" })
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "streamer.settingsEditor.saveAsTemplate" })
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "common.cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "common.save" })).toBeInTheDocument();

    await user.clear(screen.getByPlaceholderText("streamer.settingsEditor.streamTitlePlaceholder"));
    expect(screen.getByRole("button", { name: "common.save" })).toHaveAttribute(
      "title",
      "streamer.settingsEditor.titleRequired"
    );
    expect(
      screen.getByRole("button", { name: "streamer.settingsEditor.saveAsTemplate" })
    ).toHaveAttribute("title", "streamer.settingsEditor.titleRequired");
  });

  it("disables manage-templates while settings first load, close stays enabled (AAZ)", async () => {
    let resolveSettings: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSettings = resolve;
        })
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    expect(screen.getByTitle("manageTemplates")).toBeDisabled();
    expect(screen.getByRole("button", { name: "close" })).toBeEnabled();

    resolveSettings?.(
      createJsonResponse({
        title: "Current title",
        gameId: "game-1",
        gameName: "Old Game",
        tags: [],
        language: "zh-tw",
      })
    );
    await screen.findByDisplayValue("Current title");
    expect(screen.getByTitle("manageTemplates")).toBeEnabled();
  });

  it("disables footer actions while reopening refetch is pending (AAZ)", async () => {
    // 關閉時表單與 settings 已清空，快取舊值在重抓完成前不填入。
    // manageTemplates 只由 loading 停用；save 另有 settings 為 null、
    // saveAsTemplate 另有標題空白同時成立（條件冗餘，元件測試分不出）。
    // 本測試只驗證重抓期間三者都不可用。
    let settingsMode: "ok" | "pending" = "ok";
    let resolveSettings: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          if (settingsMode === "pending") {
            return new Promise((resolve) => {
              resolveSettings = resolve;
            });
          }
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: ["alpha"],
              language: "zh-tw",
            })
          );
        }
        return Promise.resolve(createJsonResponse([]));
      }
    );

    const { rerender } = render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");
    expect(screen.getByRole("button", { name: "save" })).toBeEnabled();

    rerender(<StreamSettingsEditor isOpen={false} onClose={mockOnClose} />);
    settingsMode = "pending";
    rerender(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    expect(screen.getByTitle("manageTemplates")).toBeDisabled();
    expect(screen.getByRole("button", { name: "saveAsTemplate" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled();

    resolveSettings?.(
      createJsonResponse({
        title: "Current title",
        gameId: "game-1",
        gameName: "Old Game",
        tags: ["alpha"],
        language: "zh-tw",
      })
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "save" })).toBeEnabled();
    });
  });

  it("disables save when reopening refetch fails but cached settings remain (AAZ)", async () => {
    // 快取仍有上次設定，但重抓失敗不以舊值填表；settings 為 null
    // 與 error 同時使 save 停用。
    let settingsMode: "ok" | "fail" = "ok";
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          if (settingsMode === "fail") {
            return Promise.resolve({
              ok: false,
              status: 500,
              statusText: "Broken",
              json: async () => ({}),
            });
          }
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: ["alpha"],
              language: "zh-tw",
            })
          );
        }
        return Promise.resolve(createJsonResponse([]));
      }
    );

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    rerender(<StreamSettingsEditor isOpen={false} onClose={mockOnClose} />);
    settingsMode = "fail";
    rerender(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    expect(await screen.findByText("loadError (serverError)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled();
    errorSpy.mockRestore();
  });

  it("header close and footer cancel each call onClose (AAZ)", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    // 先改標題：沒有變更時 onSave 也只會呼叫 onClose、不送請求，
    // 下方「沒有送出儲存」的斷言就分不出 cancel 接錯。
    await user.type(await screen.findByDisplayValue("Current title"), "!");

    await user.click(screen.getByRole("button", { name: "close" }));
    expect(mockOnClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "cancel" }));
    expect(mockOnClose).toHaveBeenCalledTimes(2);
    // cancel 接錯成 onSave 時儲存成功也會呼叫 onClose，次數測不出；
    // 須同時斷言沒有送出儲存。
    expect(
      (global.fetch as jest.Mock).mock.calls.some(
        ([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
          String(input).endsWith("/api/streamer/settings") && init?.method === "POST"
      )
    ).toBe(false);
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it("resets the template loader select after loading a template (AAZ)", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    const select = screen.getByRole("combobox");
    expect(select).toHaveValue("");
    await user.selectOptions(select, "tpl-1");
    await waitFor(() => {
      expect(screen.getByDisplayValue("Template title")).toBeInTheDocument();
    });
    expect(select).toHaveValue("");
  });

  it("renders no template loader when there are no templates (AAZ)", async () => {
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: [],
              language: "zh-tw",
            })
          );
        }
        return Promise.resolve(createJsonResponse([]));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("shows saving state and disables save while the save POST is pending (AAZ)", async () => {
    const user = userEvent.setup();
    mockNamespacedTranslations = true;
    let resolveSave: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementation(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/streamer/settings") && !init?.method) {
          return Promise.resolve(
            createJsonResponse({
              title: "Current title",
              gameId: "game-1",
              gameName: "Old Game",
              tags: ["alpha"],
              language: "zh-tw",
            })
          );
        }
        if (url.endsWith("/api/streamer/settings") && init?.method === "POST") {
          return new Promise((resolve) => {
            resolveSave = resolve;
          });
        }
        return Promise.resolve(createJsonResponse([]));
      }
    );

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    // 沒有變更時儲存不送請求，先改標題。
    await user.type(await screen.findByDisplayValue("Current title"), "!");

    await user.click(screen.getByRole("button", { name: "common.save" }));
    const savingButton = await screen.findByRole("button", {
      name: "streamer.settingsEditor.saving",
    });
    expect(savingButton).toBeDisabled();
    // 儲存鈕停用後焦點由 DialogPanel 拉回 panel，不掉到 body。
    expect(screen.getByRole("dialog", { name: "streamer.settingsEditor.title" })).toHaveFocus();

    resolveSave?.(createJsonResponse({ success: true }));
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("streamer.settingsEditor.saveSuccess");
    });
  });

  it("disables save while a tag is pending or a game query is unselected (AAZ)", async () => {
    const user = userEvent.setup();
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");
    const saveButton = screen.getByRole("button", { name: "save" });
    expect(saveButton).toBeEnabled();

    await user.type(screen.getByPlaceholderText("tagsPlaceholder"), "beta");
    expect(saveButton).toBeDisabled();
    await user.clear(screen.getByPlaceholderText("tagsPlaceholder"));
    expect(saveButton).toBeEnabled();

    // 只打一個字避開遊戲搜尋（短查詢不搜尋），未選分類仍停用儲存。
    await user.clear(screen.getByPlaceholderText("gameCategoryPlaceholder"));
    await user.type(screen.getByPlaceholderText("gameCategoryPlaceholder"), "x");
    expect(saveButton).toBeDisabled();
    await user.clear(screen.getByPlaceholderText("gameCategoryPlaceholder"));
    expect(saveButton).toBeEnabled();
  });
});

describe("StreamSettingsEditor title & re-auth handling (round 6 CP)", () => {
  const mockOnClose = jest.fn();

  function mockApi(options: {
    settingsTitle?: string;
    settingsResponse?: unknown;
    saveResponse?: unknown;
  }) {
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/streamer/settings") && !init?.method) {
        return (
          options.settingsResponse ??
          createJsonResponse({
            title: options.settingsTitle ?? "Current title",
            gameId: "game-1",
            gameName: "Old Game",
            tags: ["alpha"],
            language: "zh-tw",
          })
        );
      }
      if (url.endsWith("/api/streamer/templates") && !init?.method) {
        return createJsonResponse([]);
      }
      if (url.endsWith("/api/streamer/settings") && init?.method === "POST") {
        return options.saveResponse ?? createJsonResponse({ success: true });
      }
      return createJsonResponse({});
    }) as jest.Mock;
  }

  function findSettingsPost() {
    return (global.fetch as jest.Mock).mock.calls.find(
      ([input, init]: [RequestInfo | URL, RequestInit | undefined]) =>
        String(input).endsWith("/api/streamer/settings") && init?.method === "POST"
    );
  }

  const reauthResponse = {
    ok: false,
    status: 403,
    statusText: "Forbidden",
    json: async () => ({
      error: "Twitch authorization expired. Please re-authenticate.",
      code: "TWITCH_REAUTH_REQUIRED",
    }),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    __resetSessionRefreshForTesting();
  });

  it("disables save and save-as-template with a reason when the title is cleared", async () => {
    const user = userEvent.setup();
    mockApi({});
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    await user.clear(screen.getByPlaceholderText("streamTitlePlaceholder"));
    await user.type(screen.getByPlaceholderText("streamTitlePlaceholder"), "   ");

    expect(screen.getByRole("alert")).toHaveTextContent("titleRequired");
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "saveAsTemplate" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "save" }));
    expect(findSettingsPost()).toBeUndefined();
  });

  it("sends a trimmed title only when it changed", async () => {
    const user = userEvent.setup();
    mockApi({});
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    await user.clear(screen.getByPlaceholderText("streamTitlePlaceholder"));
    await user.type(screen.getByPlaceholderText("streamTitlePlaceholder"), "  New title  ");
    await user.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("saveSuccess"));
    expect(JSON.parse(String(findSettingsPost()?.[1]?.body))).toMatchObject({
      title: "New title",
    });
  });

  it("still saves tags when the channel title was already empty", async () => {
    const user = userEvent.setup();
    mockApi({ settingsTitle: "" });
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    expect(await screen.findByText("alpha")).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText("tagsPlaceholder"), "beta{enter}");
    expect(screen.getByRole("button", { name: "save" })).toBeEnabled();
    // 建模板 title 必填，仍停用
    expect(screen.getByRole("button", { name: "saveAsTemplate" })).toBeDisabled();
    // title 屬性只掛在 saveAsTemplate（isTitleBlank），save 的
    // title 屬性看 isSaveBlockedByTitle，此情境為 false 不掛；
    // 兩旗標對調時這組斷言會紅（標題清空情境兩者皆 true 測不出）。
    expect(screen.getByRole("button", { name: "saveAsTemplate" })).toHaveAttribute(
      "title",
      "titleRequired"
    );
    expect(screen.getByRole("button", { name: "save" })).not.toHaveAttribute("title");
    await user.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("saveSuccess"));
    const body = JSON.parse(String(findSettingsPost()?.[1]?.body));
    expect(body).not.toHaveProperty("title");
    expect(body.tags).toEqual(["alpha", "beta"]);
  });

  it("offers re-authorization when loading settings needs Twitch re-auth", async () => {
    const user = userEvent.setup();
    mockApi({ settingsResponse: reauthResponse });
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    expect(await screen.findByText("reauthRequired")).toBeInTheDocument();
    expect(screen.queryByText(/loadError/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "reauthorizeButton" }));
    expect(mockStartLoginRedirect).toHaveBeenCalledWith("streamer");
  });

  it("does not offer re-authorization for other load failures", async () => {
    mockApi({
      settingsResponse: { ok: false, status: 500, json: async () => ({ error: "Broken" }) },
    });
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);

    expect(await screen.findByText("loadError (serverError)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "reauthorizeButton" })).not.toBeInTheDocument();
  });

  // 對話框把 Tab 鎖在框內，按鈕只放 toast 時鍵盤按不到，框內也要有
  it("offers re-authorization in the toast and the dialog when saving needs it", async () => {
    // 帶 namespace 斷言：按鈕文字與表單文案在不同 namespace，寫錯會顯示鍵名
    mockNamespacedTranslations = true;
    const reauthorizeLabel = "streamer.reauthorizeButton";
    const reauthMessage = "streamer.settingsEditor.reauthRequired";
    const user = userEvent.setup();
    mockApi({ saveResponse: reauthResponse });
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await user.type(await screen.findByDisplayValue("Current title"), "!");
    expect(screen.queryByRole("button", { name: reauthorizeLabel })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "common.save" }));

    const dialog = screen.getByRole("dialog", { name: "streamer.settingsEditor.title" });
    const button = await within(dialog).findByRole("button", { name: reauthorizeLabel });
    expect(within(dialog).getByText(reauthMessage)).toBeInTheDocument();
    // 還沒儲存的編輯要留著
    expect(screen.getByDisplayValue("Current title!")).toBeInTheDocument();
    expect(mockOnClose).not.toHaveBeenCalled();
    await user.click(button);
    expect(mockStartLoginRedirect).toHaveBeenCalledTimes(1);
    expect(mockStartLoginRedirect).toHaveBeenCalledWith("streamer");

    expect(mockToastError).toHaveBeenCalledTimes(1);
    const [message, options] = mockToastError.mock.calls[0]!;
    expect(message).toBe(reauthMessage);
    expect(options.action.label).toBe(reauthorizeLabel);
    options.action.onClick();
    expect(mockStartLoginRedirect).toHaveBeenCalledTimes(2);
    expect(mockStartLoginRedirect).toHaveBeenLastCalledWith("streamer");
  });

  it("keeps the generic save error for other 403 responses", async () => {
    const user = userEvent.setup();
    mockApi({
      saveResponse: { ok: false, status: 403, json: async () => ({ error: "Forbidden" }) },
    });
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await user.type(await screen.findByDisplayValue("Current title"), "!");

    await user.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("saveError"));
    expect(screen.queryByRole("button", { name: "reauthorizeButton" })).not.toBeInTheDocument();
  });
  // 設定載入失敗時儲存停用，不可送出空 tags 清空 Twitch 標籤
  it("disables save when settings fail to load (MM)", async () => {
    (global.fetch as jest.Mock).mockImplementationOnce(async () => ({
      ok: false,
      status: 500,
      statusText: "Broken",
      json: async () => ({}),
    }));
    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    expect(await screen.findByText("loadError (serverError)")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "save" })[0]).toBeDisabled();
  });
  // 遊戲搜尋上游失敗（502）顯示搜尋失敗，不偽裝查無結果
  it("shows game search failure when search API returns 502 (LP/LY)", async () => {
    const user = userEvent.setup();
    const baseFetch = global.fetch as jest.Mock;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/streamer/games/search")) {
        return { ok: false, status: 502, json: async () => ({ error: "unavailable" }) };
      }
      return baseFetch(input, init);
    }) as jest.Mock;

    render(<StreamSettingsEditor isOpen onClose={mockOnClose} />);
    await screen.findByDisplayValue("Current title");

    const gameInput = screen.getByPlaceholderText("gameCategoryPlaceholder");
    await user.clear(gameInput);
    await user.type(gameInput, "elden");

    // 搜尋失敗硬編 role="alert" 播報（modal 內不納槽位）
    expect(await screen.findByText("gameSearchFailed")).toHaveAttribute("role", "alert");
  });
});

function createJsonResponse(payload: unknown) {
  return {
    ok: true,
    json: async () => payload,
  };
}
