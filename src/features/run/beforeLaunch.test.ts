import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBuildToolLaunch } from "@/platform/buildModel";
import type { BuildTool, RunConfig } from "@/platform/ipc";
import { runBeforeLaunch } from "./beforeLaunch";
import { setBeforeLaunchRunner, startRun } from "./store";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = null;
  },
}));
vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  startRun: vi.fn(),
}));

const config: RunConfig = {
  id: "app",
  name: "Application",
  kind: "shell",
  command: "start",
  args: [],
  env: {},
  cwd: null,
  detected: false,
  isTest: false,
};

function buildProvider(tool: BuildTool) {
  return vi.fn(() => ({ ...config, id: tool, kind: tool, command: tool, cwd: "web" }));
}

const start = vi.mocked(startRun);
afterEach(() => {
  setBeforeLaunchRunner(null);
  start.mockReset();
});

describe("before-launch build tool tasks", () => {
  it.each(["maven", "gradle"] as const)("waits for %s to exit before starting the next task", async (tool) => {
    const provider = buildProvider(tool);
    const dispose = registerBuildToolLaunch(provider);
    try {
      start.mockResolvedValue({ status: "running" } as never);
      const done = runBeforeLaunch(
        {
          ...config,
          beforeLaunch: [
            { kind: tool, target: "clean test", projectDir: "web" },
            { kind: "command", target: "echo next" },
          ],
        },
        [config.id],
        false,
      );
      expect(provider).toHaveBeenCalledWith(tool, "clean test", "web");
      expect(start).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: tool, command: tool, cwd: "web", id: `${tool}:before:app` }),
        undefined,
        undefined,
        expect.objectContaining({ chain: [config.id], show: false }),
      );
      start.mock.calls[0]![3]!.onExit!(0, false);
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      expect(start.mock.calls[1]![0].command).toBe("echo next");
      start.mock.calls[1]![3]!.onExit!(0, false);
      await expect(done).resolves.toBe(true);
    } finally {
      dispose();
    }
  });

  it.each(["maven", "gradle"] as const)("aborts the launch after a non-zero exit from %s", async (tool) => {
    const dispose = registerBuildToolLaunch(buildProvider(tool));
    try {
      start.mockResolvedValue({ status: "running" } as never);
      const done = runBeforeLaunch(
        {
          ...config,
          beforeLaunch: [
            { kind: tool, target: "test", projectDir: "web" },
            { kind: "command", target: "echo next" },
          ],
        },
        [config.id],
      );
      start.mock.calls[0]![3]!.onExit!(1, false);
      await expect(done).resolves.toBe(false);
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("aborts when the selected build project is no longer available", async () => {
    const dispose = registerBuildToolLaunch(() => null);
    try {
      await expect(
        runBeforeLaunch({ ...config, beforeLaunch: [{ kind: "maven", target: "verify", projectDir: "removed" }] }, []),
      ).resolves.toBe(false);
      expect(start).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
