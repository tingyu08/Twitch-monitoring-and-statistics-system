/**
 * 第 6 輪審查 ABM（ABI 殘餘）：三 hook 共用同一則 settings message，
 * 各自的清訊息 timer 不得清掉後來設的訊息（跨 hook 與同文案連發）。
 * 以真 useState 組三 hook（比照 page.tsx），斷言當前 message 值。
 */
import { useState } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { usePrivacySettings } from "../usePrivacySettings";
import { useDeletionStatus } from "../useDeletionStatus";
import { useExportJob } from "../useExportJob";
import {
  cancelDeletion,
  createExportJob,
  deleteAccount,
  getDeletionStatus,
  getExportJobStatus,
  updateConsentSetting,
} from "@/lib/api/privacy";
import { viewerApi } from "@/lib/api/viewer";
import type { SettingsMessage } from "../../types";
import type { PrivacyDataSource } from "../usePrivacyData";

jest.mock("@/lib/api/privacy", () => ({
  cancelDeletion: jest.fn(),
  createExportJob: jest.fn(),
  deleteAccount: jest.fn(),
  getDeletionStatus: jest.fn(),
  getExportJobStatus: jest.fn(),
  updateConsentSetting: jest.fn(),
}));
jest.mock("@/lib/api/viewer", () => ({
  viewerApi: { updatePrivacySettings: jest.fn() },
}));
jest.mock("@/lib/api/httpClient", () => ({
  fetchWithRefresh: jest.fn(),
}));

const SAVED = { type: "success", text: "settings.dataManagement.settingsSaved" };
const PROCESSING = { type: "success", text: "settings.dataManagement.exportProcessing" };
const COMPLETED = { type: "success", text: "settings.dataManagement.exportCompleted" };
const DELETE_REQUESTED = { type: "success", text: "settings.dataManagement.deleteRequested" };
const LATER: SettingsMessage = { type: "error", text: "later-message" };

const source = {
  data: {
    consentData: { settings: { collectChatMessages: true } },
    summary: null,
    deletionData: { hasPendingDeletion: false },
    privacySettings: { pauseCollection: false },
  },
  dataUpdatedAt: 1,
  isError: false,
  errorUpdatedAt: 0,
} as unknown as PrivacyDataSource;

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    () => {
      const [message, setMessage] = useState<SettingsMessage | null>(null);
      const privacy = usePrivacySettings(source, setMessage);
      const deletion = useDeletionStatus(source, setMessage);
      const exportJob = useExportJob(setMessage);
      return { message, setMessage, privacy, deletion, exportJob };
    },
    { wrapper }
  );
}

const advance = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
const run = (fn: () => Promise<void>) =>
  act(async () => {
    await fn();
  });

describe("settings message clear timers (ABM)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    (updateConsentSetting as jest.Mock).mockResolvedValue({ success: true });
    (viewerApi.updatePrivacySettings as jest.Mock).mockResolvedValue({ success: true });
    (deleteAccount as jest.Mock).mockResolvedValue({});
    (cancelDeletion as jest.Mock).mockResolvedValue({});
    (getDeletionStatus as jest.Mock).mockResolvedValue({ hasPendingDeletion: false });
    (createExportJob as jest.Mock).mockResolvedValue({ jobId: "job-1", status: "processing" });
    (getExportJobStatus as jest.Mock).mockResolvedValue({
      job: { status: "processing", downloadReady: false },
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("privacy toggle timer does not clear a later export processing message", async () => {
    const { result } = setup();
    await run(() => result.current.privacy.handleToggle("collectChatMessages"));
    expect(result.current.message).toEqual(SAVED);

    await advance(1000);
    let done!: Promise<void>;
    act(() => {
      done = result.current.exportJob.handleExport();
    });
    await advance(0);
    expect(result.current.message).toEqual(PROCESSING);

    await advance(2000); // privacy 的 3 秒清除點（同時是第一次 poll）
    expect(result.current.message).toEqual(PROCESSING);
    await advance(10000);
    expect(result.current.message).not.toBeNull();
    void done;
  });

  it("same-text saved message from another toggle gets its own full 3 seconds", async () => {
    const { result } = setup();
    await run(() => result.current.privacy.handleToggle("collectChatMessages"));
    expect(result.current.message).toEqual(SAVED);

    await advance(1000);
    await run(() => result.current.privacy.handlePauseToggle());
    expect(result.current.message).toEqual(SAVED);

    await advance(2999); // 第一則的清除點（3 秒）已過
    expect(result.current.message).toEqual(SAVED);
    await advance(1); // 第二則自己的 3 秒（4 秒）
    expect(result.current.message).toBeNull();
  });

  it("pause toggle timer does not clear a later message", async () => {
    const { result } = setup();
    await run(() => result.current.privacy.handlePauseToggle());
    expect(result.current.message).toEqual(SAVED);

    await advance(1000);
    act(() => result.current.setMessage(LATER));
    await advance(2000);
    expect(result.current.message).toEqual(LATER);
  });

  it("deletion request 5s timer does not clear a later saved message", async () => {
    const { result } = setup();
    await run(() => result.current.deletion.handleDeleteAccount());
    expect(result.current.message).toEqual(DELETE_REQUESTED);

    await advance(4000);
    await run(() => result.current.privacy.handleToggle("collectChatMessages"));
    expect(result.current.message).toEqual(SAVED);

    await advance(1000); // 刪除請求的 5 秒清除點
    expect(result.current.message).toEqual(SAVED);
    await advance(2000); // saved 自己的 3 秒
    expect(result.current.message).toBeNull();
  });

  it("cancel deletion timer does not clear a later message", async () => {
    const { result } = setup();
    await run(() => result.current.deletion.handleCancelDeletion());
    expect(result.current.message).toEqual({
      type: "success",
      text: "settings.dataManagement.deletionCancelled",
    });

    await advance(1000);
    act(() => result.current.setMessage(LATER));
    await advance(2000);
    expect(result.current.message).toEqual(LATER);
  });

  it("export completed timer does not clear a later saved message", async () => {
    (createExportJob as jest.Mock).mockResolvedValue({ jobId: "job-1", status: "completed" });
    const { result } = setup();
    await run(() => result.current.exportJob.handleExport());
    expect(result.current.message).toEqual(COMPLETED);

    await advance(1000);
    await run(() => result.current.privacy.handleToggle("collectChatMessages"));
    expect(result.current.message).toEqual(SAVED);

    await advance(2000); // export 的 3 秒清除點
    expect(result.current.message).toEqual(SAVED);
    await advance(1000); // saved 自己的 3 秒
    expect(result.current.message).toBeNull();
  });

  it("deletion message timer starts only after the status refresh (characterization)", async () => {
    let resolveRefresh!: (value: unknown) => void;
    (getDeletionStatus as jest.Mock).mockImplementation(
      () => new Promise((resolve) => (resolveRefresh = resolve))
    );
    const { result } = setup();
    let done!: Promise<void>;
    act(() => {
      done = result.current.deletion.handleDeleteAccount();
    });
    await advance(0);
    expect(result.current.message).toEqual(DELETE_REQUESTED);

    await advance(6000); // refresh 卡住期間訊息不消失
    expect(result.current.message).toEqual(DELETE_REQUESTED);
    resolveRefresh({ hasPendingDeletion: true });
    await run(async () => {
      await done;
    });
    await advance(4999);
    expect(result.current.message).toEqual(DELETE_REQUESTED);
    await advance(1);
    expect(result.current.message).toBeNull();
  });

  it("pause toggle and cancel deletion clear their own messages", async () => {
    const { result } = setup();
    await run(() => result.current.privacy.handlePauseToggle());
    expect(result.current.message).toEqual(SAVED);
    await advance(3000);
    expect(result.current.message).toBeNull();

    await run(() => result.current.deletion.handleCancelDeletion());
    expect(result.current.message).toEqual({
      type: "success",
      text: "settings.dataManagement.deletionCancelled",
    });
    await advance(2999);
    expect(result.current.message).not.toBeNull();
    await advance(1);
    expect(result.current.message).toBeNull();
  });

  it("still clears its own message when nothing replaces it", async () => {
    const { result } = setup();
    await run(() => result.current.privacy.handleToggle("collectChatMessages"));
    expect(result.current.message).toEqual(SAVED);
    await advance(2999);
    expect(result.current.message).toEqual(SAVED);
    await advance(1);
    expect(result.current.message).toBeNull();
  });
});
