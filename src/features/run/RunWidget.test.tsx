import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { getAction, registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { activate } from "./index";
import { RunWidget } from "./RunWidget";
import { resetRuns, useRun, type RunSession } from "./store";

const config = (id: string): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "sleep",
  args: ["60"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
});
const app = config("SdCloudOaApplication");
const npm = config("sdcloud-oa-vue3: npm run dev");
const run = (c: RunConfig, startedAt = 1): RunSession => ({
  id: c.id,
  config: c,
  runId: 1,
  status: "running",
  exitCode: null,
  startedAt,
  endedAt: null,
  stdinClosed: false,
});

let dispose: () => void;
beforeEach(() => {
  useProject.setState({ project: null });
  resetRuns();
  useRun.setState({ configs: [app, npm], selectedId: app.id, loaded: true });
  setContext("projectOpen", true);
  dispose = activate();
});
afterEach(() => {
  cleanup();
  dispose();
  vi.restoreAllMocks();
  useRun.setState({ configs: [], selectedId: null, loaded: false });
});

it("offers Run for the selected configuration and opens the chooser without one", () => {
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Run '${app.name}'` })).toBeEnabled();
  act(() => useRun.setState({ selectedId: null }));
  expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
});

it("runs the selected configuration from the widget", async () => {
  const original = getAction("run.run")!;
  const executed: unknown[] = [];
  registerAction({ ...original, run: ({ arg }) => void executed.push(arg) });
  try {
    render(<RunWidget />);
    fireEvent.click(screen.getByRole("button", { name: `Run '${app.name}'` }));
    await act(async () => {});
    expect(executed).toEqual(["widget"]);
  } finally {
    registerAction(original);
  }
});

it("shows Rerun for the selected running configuration and lists all processes on Stop", async () => {
  useRun.setState({ sessions: [run(app), run(npm, 2)] });
  render(<RunWidget />);
  expect(screen.getByRole("button", { name: `Rerun '${app.name}'` })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Stop (2 running)" })).toBeEnabled();
});

it("keeps Stop available during startup and restores Rerun immediately when running", () => {
  useRun.setState({ sessions: [{ ...run(app), status: "starting" }] });
  render(<RunWidget />);
  expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: `Rerun '${app.name}'` })).toBeNull();
  expect(screen.getByRole("button", { name: `Stop '${app.name}'` })).toBeEnabled();
  act(() => useRun.setState({ sessions: [run(app)] }));
});

it("does not replay startup feedback when selecting an already running configuration", () => {
  useRun.setState({ sessions: [run(app), run(npm, 2)], selectedId: npm.id });
  render(<RunWidget />);
  expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  expect(screen.getByRole("button", { name: `Rerun '${npm.name}'` })).toBeEnabled();
});

it("keeps each configuration's launch feedback while two launches overlap", async () => {
  const original = getAction("run.run")!;
  const finish: (() => void)[] = [];
  registerAction({ ...original, run: () => new Promise<void>((resolve) => finish.push(resolve)) });
  try {
    render(<RunWidget />);
    fireEvent.click(screen.getByRole("button", { name: `Run '${app.name}'` }));
    act(() => useRun.setState({ selectedId: npm.id }));
    fireEvent.click(screen.getByRole("button", { name: `Run '${npm.name}'` }));
    expect(finish).toHaveLength(2);
    expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
    await act(async () => finish[0]!());
    expect(screen.getByRole("status", { name: "Starting…" })).toBeTruthy();
    // Going back to the first configuration still shows its own launch was acknowledged.
    act(() => useRun.setState({ selectedId: app.id }));
    expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
    act(() => useRun.setState({ selectedId: npm.id }));
    await act(async () => finish[1]!());
    expect(screen.queryByRole("status", { name: "Starting…" })).toBeNull();
  } finally {
    await act(async () => finish.forEach((resolve) => resolve()));
    registerAction(original);
  }
});
