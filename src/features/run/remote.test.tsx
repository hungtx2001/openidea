import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn(),
  runStop: vi.fn(() => Promise.resolve({ status: "ok" as const, data: null })),
  runSaveConfigs: vi.fn((_configs: unknown) => Promise.resolve({ status: "ok" as const, data: null })),
  runConfigs: vi.fn(() => Promise.resolve({ status: "ok" as const, data: [] as unknown[] })),
  sshTrustHost: vi.fn((_id: string) => Promise.resolve({ status: "ok" as const, data: null })),
  sshSetSecret: vi.fn((_id: string, _secret: string | null, _save: boolean) => Promise.resolve()),
}));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const promptSecret = vi.hoisted(() => vi.fn(async (_m: string, save: boolean) => ({ secret: "pw", save })));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));
vi.mock("@/workbench/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/messages")>()),
  confirm,
}));
vi.mock("./dialogs", () => ({
  confirmRerun: vi.fn(async () => true),
  confirmTerminate: vi.fn(),
  promptValue: vi.fn(),
  promptSecret,
  RunDialogsOverlay: () => null,
}));

import { IpcError, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { withRunTarget } from "@/platform/runTargetSelection";
import { DEFAULT_RUN_TARGET, type RunTargetValid } from "@/platform/remoteSettings";
import {
  provideNotificationService,
  provideToolWindowService,
  type RunConfigTypeContribution,
  type ToolWindowService,
} from "@/workbench/contributions";
import { ConfigForm } from "./ConfigForm";
import { duplicateConfig, upsertConfig, userConfigs } from "./configs";
import { containerTarget, remoteLabel, startRemedy, startWithRemedies, withTarget, type RemedyDeps } from "./remote";
import { resetRuns, saveUserConfigs, startRun } from "./store";
import { blankTemplate, BUILTIN_TYPES, newConfigOfType } from "./types";

const cfg = (id: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "python3",
  args: ["main.py"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  ...extra,
});

const box: RunTargetValid = {
  ...DEFAULT_RUN_TARGET,
  id: "box",
  name: "Build box",
  sshConfig: "ssh1",
  projectRoot: "",
  syncBeforeRun: true,
  python: "",
  node: "",
  java: "",
  php: "",
};

const ok = { status: "ok" as const, data: { id: 3, configId: "app", name: "app", pid: 1, running: true, pty: false } };
const fail = (message: string, kind = "permissionDenied") => ({ status: "error" as const, error: { kind, message } });

const notify = vi.fn();

beforeEach(() => {
  resetRuns();
  for (const f of Object.values(ipc)) f.mockClear();
  confirm.mockClear();
  confirm.mockResolvedValue(true);
  promptSecret.mockClear();
  notify.mockClear();
  provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify });
  useProject.setState({
    settings: {
      runTargets: [box],
      ssh: { configs: [{ id: "ssh1", name: "Box", host: "box", user: "me", auth: "password", saveSecret: true }] },
    } as never,
  });
});
afterEach(() => useProject.setState({ settings: null }));

describe("run targets", () => {
  it("label remote configurations with their target", () => {
    expect(remoteLabel(cfg("app", { target: "box" }))).toBe("app @ Build box");
    expect(remoteLabel(cfg("app", { target: "gone" }))).toBe("app @ gone");
    expect(remoteLabel(cfg("app"))).toBe("app");
  });

  it("round-trip through edits, copies, templates and saving", async () => {
    const remote = withTarget(cfg("app"), "box");
    expect(remote.target).toBe("box");
    expect("target" in withTarget(remote, "")).toBe(false);
    expect(duplicateConfig(remote, [remote]).target).toBe("box");
    const [edited] = upsertConfig([], { ...remote, detected: true });
    expect(edited!.target).toBe("box");

    const type: RunConfigTypeContribution = {
      id: "test-py",
      label: "Test Python",
      icon: "file-python",
      fields: [],
      commandLine: () => ({ command: "python3", args: [] }),
    };
    expect(newConfigOfType(type, [], { ...cfg("template:test-py"), target: "box" }).target).toBe("box");

    await saveUserConfigs(userConfigs([remote, cfg("local")]));
    const saved = ipc.runSaveConfigs.mock.calls[0]![0] as RunConfig[];
    expect(saved.map((c) => c.target)).toEqual(["box", undefined]);
  });

  it.each([
    { ports: ["8019:8069"], runOptions: "--no-deps" },
    { ports: [], runOptions: "" },
  ])("copies the template Compose override without sharing it: %j", (pair) => {
    const type = BUILTIN_TYPES.find((t) => t.id === "shell")!;
    const template = { ...blankTemplate(type), target: "stack", composeOverride: pair };
    const first = newConfigOfType(type, [], template);
    const second = newConfigOfType(type, [first], template);
    expect(first.composeOverride).toEqual(pair);
    first.composeOverride!.ports.push("8020:8069");
    first.composeOverride!.runOptions = "--service-ports";
    expect(template.composeOverride).not.toBe(first.composeOverride);
    expect(second.composeOverride).toEqual(pair);
    expect(pair.ports).not.toContain("8020:8069");
  });

  it("warns only about other process configurations publishing on the same effective Compose target", () => {
    const stack = { ...box, id: "stack", kind: "compose", ports: ["8019:8069"] };
    useProject.setState({ settings: { runTargets: [stack], run: { defaultTarget: stack.id } } as never });
    const blue = cfg("Blue", { target: stack.id });
    const all = [
      blue,
      cfg("Default"),
      cfg("Remote", { target: "elsewhere" }),
      cfg("Local", { target: "" }),
      cfg("template:shell"),
      cfg("Group", { kind: "compound" }),
      cfg("Empty", { composeOverride: { ports: [], runOptions: "" } }),
    ];
    const form = (template = false, peers = all) => (
      <ConfigForm
        config={blue}
        all={peers}
        type={undefined}
        errors={{}}
        onChange={vi.fn()}
        template={template}
        modifyRequest={0}
      />
    );
    const view = render(form());
    const warning = () => screen.queryByRole("status");
    expect(warning()).toHaveTextContent(/Default/);
    expect(warning()).not.toHaveTextContent(/Blue|Remote|Local|template|Group|Empty/);
    view.rerender(form(true));
    expect(warning()).not.toBeInTheDocument();
    view.rerender(form(false, [blue]));
    expect(warning()).not.toBeInTheDocument();
  });

  it("inherits the effective Compose pair live and detaches both values together", () => {
    const stack = { ...box, id: "stack", kind: "compose", ports: ["8019:8069"], runOptions: "--no-deps" };
    const others = [box, { ...box, id: "image", kind: "docker" }, { ...box, id: "distro", kind: "wsl" }];
    const settings = { runTargets: [...others, stack], run: { defaultTarget: "stack" } };
    useProject.setState({ settings: settings as never });
    const change = vi.fn();
    const form = (config: RunConfig) => (
      <ConfigForm config={config} all={[]} type={undefined} errors={{}} onChange={change} modifyRequest={0} />
    );
    const blue = cfg("Blue");
    const view = render(form(blue));
    const toggle = () => screen.getByRole("checkbox", { name: "Inherit ports and run options from target" });
    const ports = () => screen.getByRole("textbox", { name: "Published ports" });
    const options = () => screen.getByRole("textbox", { name: "Run options" });
    expect(toggle()).toBeChecked();
    expect(ports()).toHaveAttribute("readonly");
    expect(options()).toHaveAttribute("readonly");
    fireEvent.click(toggle());
    const green = { ...change.mock.lastCall![0], id: "Green" };
    expect(green.composeOverride).toEqual({ ports: stack.ports, runOptions: stack.runOptions });
    act(() =>
      useProject.setState({
        settings: {
          ...settings,
          runTargets: [...others, { ...stack, ports: ["9000:8069"], runOptions: "--label live=yes" }],
        } as never,
      }),
    );
    expect(ports()).toHaveValue("9000:8069");
    expect(options()).toHaveValue("--label live=yes");
    view.rerender(form(green));
    expect(ports()).toHaveValue("8019:8069");
    expect(options()).not.toHaveAttribute("readonly");
    fireEvent.change(ports(), { target: { value: "" } });
    view.rerender(form(change.mock.lastCall![0]));
    fireEvent.change(options(), { target: { value: "" } });
    expect(change.mock.lastCall![0].composeOverride).toEqual({ ports: [], runOptions: "" });
    fireEvent.click(toggle());
    expect(change.mock.lastCall![0]).not.toHaveProperty("composeOverride");
    for (const target of ["", "box", "image", "distro", "missing"]) {
      view.rerender(form({ ...green, target }));
      expect(screen.queryByRole("textbox", { name: "Published ports" })).not.toBeInTheDocument();
    }
  });

  it("are chosen under “Run on” in the configuration form", () => {
    const onChange = vi.fn();
    render(
      <ConfigForm config={cfg("app")} all={[]} type={undefined} errors={{}} onChange={onChange} modifyRequest={0} />,
    );
    const select = screen.getByRole("button", { name: "Run on" });
    expect(select.textContent).toContain("Default run target");
    fireEvent.click(select);
    const popup = document.querySelector("[data-autofocus]")!;
    fireEvent.keyDown(popup, { key: "ArrowDown" });
    fireEvent.keyDown(popup, { key: "ArrowDown" });
    fireEvent.keyDown(popup, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ target: "box" }));
  });
});

describe("the container a run is in", () => {
  const web: RunTargetValid = { ...DEFAULT_RUN_TARGET, kind: "compose", id: "web", name: "web", service: "web" };
  const settings = (interpreter: string) =>
    useProject.setState({ settings: { runTargets: [box, web], languages: { python: { interpreter } } } as never });

  it("is the configuration's own target, else a Python configuration's interpreter target", () => {
    settings("target:web");
    const targets = [box, web];
    expect(containerTarget(cfg("a", { kind: "pytest" }), targets)).toBe("web");
    expect(containerTarget(cfg("a", { command: "/usr/bin/python3.12" }), targets)).toBe("web");
    expect(containerTarget(cfg("a", { command: "npm" }), targets)).toBeNull();
    expect(containerTarget(cfg("a", { kind: "python", target: "" }), targets)).toBeNull();
    expect(containerTarget(cfg("a", { kind: "python", target: "box" }), targets)).toBeNull();
    settings(".venv/bin/python");
    expect(containerTarget(cfg("a", { kind: "python" }), targets)).toBeNull();
    expect(containerTarget(cfg("a", { target: "web" }), targets)).toBe("web");
  });

  it("uses the Python interpreter before Default for the form, Run and Debug", () => {
    useProject.setState({
      settings: {
        run: { defaultTarget: "box" },
        languages: { python: { interpreter: "target:web" } },
        runTargets: [box, web],
      } as never,
    });
    const python = cfg("app", { kind: "fastapi" });
    expect(withRunTarget(python).target).toBe("web");
    expect(withRunTarget({ ...python, target: "" }).target).toBe("");
    expect(containerTarget(python)).toBe("web");
  });

  it("is a WSL target too: its printed paths are looked up there", () => {
    const wsl: RunTargetValid = { ...DEFAULT_RUN_TARGET, kind: "wsl", id: "w", name: "w", distro: "Ubuntu" };
    settings(".venv/bin/python");
    expect(containerTarget(cfg("a", { target: "w" }), [box, wsl])).toBe("w");
  });
});

describe("SSH remedies when starting", () => {
  it("recognise host key and secret errors", () => {
    expect(startRemedy("Unknown SSH host key for box:22 (ssh-ed25519 SHA256:x)")).toBe("trustHost");
    expect(startRemedy("SSH password required for me@box:22")).toBe("sshSecret");
    expect(startRemedy("SSH key passphrase required for /k")).toBe("sshSecret");
    expect(startRemedy("No such file or directory")).toBeNull();
  });

  const deps = (over: Partial<RemedyDeps> = {}): RemedyDeps => ({
    confirmTrust: vi.fn(async () => true),
    askSecret: vi.fn(async (_m: string, save: boolean) => ({ secret: "pw", save })),
    trustHost: vi.fn(async () => null),
    setSecret: vi.fn(async () => undefined),
    targets: () => [box],
    sshConfigs: () => [],
    ...over,
  });
  const err = (message: string) => new IpcError({ kind: "permissionDenied", message });

  it("trust the host, then ask for the password, retrying after each", async () => {
    const d = deps();
    const start = vi
      .fn()
      .mockRejectedValueOnce(err("Unknown SSH host key for box:22"))
      .mockRejectedValueOnce(err("SSH password required for me@box:22"))
      .mockResolvedValueOnce("started");
    await expect(startWithRemedies({ target: "box" }, start, d)).resolves.toBe("started");
    expect(d.trustHost).toHaveBeenCalledWith("ssh1");
    expect(d.setSecret).toHaveBeenCalledWith("ssh1", "pw", false);
    expect(start).toHaveBeenCalledTimes(3);
  });

  it("retry each remedy once and give up when declined", async () => {
    const twice = vi.fn().mockRejectedValue(err("SSH password required for me@box:22"));
    await expect(startWithRemedies({ target: "box" }, twice, deps())).rejects.toThrow("SSH password required");
    expect(twice).toHaveBeenCalledTimes(2);

    const declined = deps({ confirmTrust: vi.fn(async () => false) });
    const start = vi.fn().mockRejectedValue(err("Unknown SSH host key for box:22"));
    await expect(startWithRemedies({ target: "box" }, start, declined)).rejects.toThrow("Unknown SSH host key");
    expect(declined.trustHost).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("leave local runs alone", async () => {
    const d = deps();
    const start = vi.fn().mockRejectedValue(err("Unknown SSH host key for box:22"));
    await expect(startWithRemedies({}, start, d)).rejects.toThrow();
    expect(d.confirmTrust).not.toHaveBeenCalled();
  });

  it("startRun trusts the host and retries runStart", async () => {
    ipc.runStart.mockResolvedValueOnce(fail("Unknown SSH host key for box:22 (ssh-ed25519 SHA256:x)", "protocol"));
    ipc.runStart.mockResolvedValueOnce(fail("SSH password required for me@box:22"));
    ipc.runStart.mockResolvedValueOnce(ok);
    const session = await startRun(cfg("app", { target: "box" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ipc.sshTrustHost).toHaveBeenCalledWith("ssh1");
    // The SSH configuration saves secrets: the prompt starts with Save checked.
    expect(promptSecret).toHaveBeenCalledWith("SSH password required for me@box:22", true);
    expect(ipc.sshSetSecret).toHaveBeenCalledWith("ssh1", "pw", true);
    expect(ipc.runStart).toHaveBeenCalledTimes(3);
    expect((ipc.runStart.mock.calls[2]![0] as RunConfig).target).toBe("box");
    expect(session?.status).toBe("running");
  });

  it("startRun reports the error when the remedy is declined", async () => {
    confirm.mockResolvedValue(false);
    ipc.runStart.mockResolvedValue(fail("Unknown SSH host key for box:22", "protocol"));
    const session = await startRun(cfg("app", { target: "box" }));
    expect(ipc.runStart).toHaveBeenCalledTimes(1);
    expect(session?.status).toBe("failed");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Error running 'app @ Build box'" }));
  });
});
