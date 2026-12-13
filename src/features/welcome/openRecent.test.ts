import { beforeEach, describe, expect, it, vi } from "vitest";

const openProject = vi.fn();

vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      closeProject: vi.fn(async () => {}),
    },
  };
});
vi.mock("@/platform/project", async (orig) => {
  const real = await orig<typeof import("@/platform/project")>();
  return { ...real, openProject: (p: string) => openProject(p) };
});
const executeAction = vi.fn(async (_id: string, _arg?: unknown) => true);
vi.mock("@/platform/actions", async (orig) => {
  const real = await orig<typeof import("@/platform/actions")>();
  return {
    ...real,
    // The app feature is not loaded here: stand in for its Open Recent action.
    getAction: (id: string) =>
      id === "file.openRecentProject" ? (real.getAction("file.openRecentProject") ?? {}) : real.getAction(id),
    executeAction: (id: string, arg?: unknown) =>
      id === "file.openRecentProject" ? executeAction(id, arg) : real.executeAction(id, arg),
  };
});

const { openRecent } = await import("./recent");
const { useProject } = await import("@/platform/project");

beforeEach(() => {
  openProject.mockReset();
  executeAction.mockClear();
  useProject.setState({ project: null, lightEdit: false });
});

describe("openRecent", () => {
  it("opens a recent project locally", async () => {
    await openRecent({ path: "/p/local", name: "local" });
    expect(openProject).toHaveBeenCalledWith("/p/local");
  });

  it("joins an open that is still running instead of opening the project twice", async () => {
    let finish!: (value: { root: string }) => void;
    openProject.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const first = openRecent({ path: "/p/local", name: "local" });
    const second = openRecent({ path: "/p/local", name: "local" });
    finish({ root: "/p/local" });
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(openProject).toHaveBeenCalledTimes(1);
    await openRecent({ path: "/p/local", name: "local" });
    expect(openProject).toHaveBeenCalledTimes(2);
  });

  it("hands the window chosen with a modifier key to the Open Recent action, project open or not", async () => {
    const local = { path: "/p/local", name: "local" };
    useProject.setState({
      project: { root: "/p/other", name: "other", trusted: true, isGit: false, settings: {} },
    });
    expect(await openRecent(local, "new")).toBe(true);
    expect(executeAction).toHaveBeenLastCalledWith("file.openRecentProject", { path: "/p/local", window: "new" });
    useProject.setState({ project: null, lightEdit: false });
    expect(await openRecent(local, "same")).toBe(true);
    expect(executeAction).toHaveBeenLastCalledWith("file.openRecentProject", { path: "/p/local", window: "same" });
    expect(openProject).not.toHaveBeenCalled();
    // A plain click from a window without a project still opens the project here.
    await openRecent(local);
    expect(openProject).toHaveBeenCalledWith("/p/local");
    expect(executeAction).toHaveBeenCalledTimes(2);
  });
});
