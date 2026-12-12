import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => false,
}));

import type { RunConfig } from "@/platform/ipc";
import { ConfigChooserOverlay } from "./ConfigChooser";
import { resetRuns, useRun, type RunSession } from "./store";

const config = (id: string, name: string): RunConfig => ({
  id,
  name,
  kind: "npm",
  command: "run",
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
});
const server = config("npm:server", "server");
const worker = config("npm:worker", "worker");
const idle = config("npm:idle", "idle");

beforeEach(() => {
  resetRuns();
  const running = (c: RunConfig, startedAt: number): RunSession =>
    ({
      id: `s:${c.id}`,
      config: c,
      runId: 1,
      status: "running",
      startedAt,
      endedAt: null,
      stdinClosed: false,
    }) as RunSession;
  useRun.setState({
    configs: [server, worker, idle],
    loaded: true,
    selectedId: server.id,
    sessions: [running(server, 1), running(worker, 2)],
    chooserOpen: true,
  });
});
afterEach(() => {
  cleanup();
  useRun.setState({ sessions: [] });
});

const row = (name: string) => screen.getByRole("option", { name: new RegExp(`^${name}`) });

it("marks running configurations", () => {
  render(<ConfigChooserOverlay />);
  const marked = (name: string) => !!row(name).querySelector("[class*='chooserRunning']");
  expect([marked("server"), marked("worker"), marked("idle")]).toEqual([true, true, false]);
});

it("offers Rerun and Stop for a running configuration instead of Run", () => {
  render(<ConfigChooserOverlay />);
  fireEvent.pointerMove(row("worker"));
  expect(screen.queryByRole("button", { name: "Run 'worker'" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Stop 'worker'" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Rerun 'worker'" })).toBeInTheDocument();
});

it("keeps Run for a configuration that isn't running", () => {
  render(<ConfigChooserOverlay />);
  fireEvent.pointerMove(row("idle"));
  expect(screen.getByRole("button", { name: "Run 'idle'" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Stop 'idle'" })).not.toBeInTheDocument();
});
