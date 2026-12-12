import { describe, expect, it, vi } from "vitest";

const logFrontend = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const emitTo = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const defaultInit = () => ({
  launch: null,
  project: null,
  globalSettings: {},
  updates: false,
});
const windowTakeSettingsInit = vi.hoisted(() => vi.fn<() => Promise<unknown>>(() => Promise.resolve(defaultInit())));
const windowTakeLaunch = vi.hoisted(() => vi.fn<() => Promise<unknown>>(() => Promise.resolve(null)));
const projectCurrent = vi.hoisted(() => vi.fn<() => Promise<unknown>>(() => Promise.resolve(null)));
const settingsGetGlobal = vi.hoisted(() => vi.fn(() => Promise.resolve({})));
vi.mock("@tauri-apps/api/event", () => ({
  emitTo,
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    label: "settings-main",
    listen: () => Promise.resolve(() => {}),
    close: () => Promise.resolve(),
    setTitle: () => Promise.resolve(),
  }),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      logFrontend,
      projectCurrent,
      settingsGet: () => Promise.resolve({}),
      settingsGetGlobal,
      windowTakeLaunch,
      windowTakeSettingsInit,
    },
  };
});
const loadBuiltinPages = vi.hoisted(() =>
  vi.fn<() => Promise<() => void>>(() => Promise.reject(new Error("page failed"))),
);
const preloadBuiltinRegistry = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("../dialog/LazySettingsDialog", () => ({
  LazySettingsDialog: () => null,
  LazyProjectStructureDialog: () => null,
  loadBuiltinPages,
  preloadBuiltinRegistry,
  unloadBuiltinPages: () => {},
}));

const { activateSettingsWindow } = await import("..");
const { useProject } = await import("@/platform/project");
const { editorService } = await import("@/workbench/contributions");
const { useSettingsDialog } = await import("../model/staging");

describe("the native Settings window", () => {
  it("opens even when a page fails to register, and logs why", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    windowTakeSettingsInit.mockResolvedValueOnce(defaultInit());
    const dispose = activateSettingsWindow("main");
    expect(useSettingsDialog.getState().open).toBe(true);
    expect(useSettingsDialog.getState().pagesLoading).toBe(true);
    await vi.waitFor(() => expect(useSettingsDialog.getState().open).toBe(true));
    await vi.waitFor(() => expect(useSettingsDialog.getState().pagesLoading).toBe(false));
    expect(logFrontend).toHaveBeenCalledWith(
      "error",
      expect.stringContaining("cannot register settings pages: Error: page failed"),
    );
    dispose();
  });

  it("picks up a launch queued between windowTakeSettingsInit and listen()", async () => {
    loadBuiltinPages.mockResolvedValue(() => {});
    windowTakeLaunch.mockResolvedValueOnce({ settingsPage: "appearance", newProjects: true });
    windowTakeSettingsInit.mockResolvedValueOnce({
      launch: { settingsPage: "keymap", newProjects: false },
      project: null,
      globalSettings: {},
      updates: false,
    });

    const dispose = activateSettingsWindow("main");
    await vi.waitFor(() => expect(useSettingsDialog.getState().pagesLoading).toBe(false));
    await vi.waitFor(() => expect(useSettingsDialog.getState().newProjects).toBe(true));
    expect(useSettingsDialog.getState().pageId).toBe("appearance");

    useProject.setState({ project: null, settings: null });
    dispose();
  });

  it("provides an editorService proxy that forwards openFile to the parent window", async () => {
    emitTo.mockClear();
    loadBuiltinPages.mockResolvedValue(() => {});
    windowTakeLaunch.mockResolvedValueOnce(null);
    windowTakeSettingsInit.mockResolvedValueOnce(defaultInit());

    const dispose = activateSettingsWindow("main");
    try {
      await editorService().openFile("/Users/dev/.copilot/skills/azure-storage/SKILL.md", { focus: true });
      expect(emitTo).toHaveBeenCalledWith("main", "openidea://settings/open-file", {
        path: "/Users/dev/.copilot/skills/azure-storage/SKILL.md",
        options: { focus: true },
      });
    } finally {
      dispose();
    }
  });
});
