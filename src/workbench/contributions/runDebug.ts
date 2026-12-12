import type { JavaBuildFollower } from "@/platform/javaLaunch";
import type { ComponentType } from "react";
import type { BuildKind, RequestId, RunConfig } from "@/bindings";
import { notifyEach } from "@/platform/listeners";
import { create } from "zustand";

// ---------------------------------------------------------------------------
// Run configuration types (IDEA's "Add New Configuration" list), contributed by
// features and edited by features/run. A type is declarative: its form fields
// write `RunConfig.params`, and `commandLine` turns them into what is launched.

export interface RunConfigTypeField {
  /** Key in `RunConfig.params`. */
  key: string;
  label: string;
  /**
   * `arguments` is a compact command-line field with a multiline editor.
   * `checkbox` values are `"true"` or absent. `output` is read-only text computed by
   * `value` (not stored), with a Copy button (e.g. the JDWP agent for the remote JVM).
   */
  control?: "text" | "textarea" | "arguments" | "select" | "checkbox" | "output";
  mono?: boolean;
  /** Visible lines of a `textarea` (default 4). */
  rows?: number;
  placeholder?: string;
  options?: ReadonlyArray<{ value: string; label: string; detail?: string }>;
  /**
   * A `select`'s further options, read when the form shows it and when its value changes
   * (installed JDKs, build modules); `value` is the current one.
   */
  loadOptions?(value: string): Promise<ReadonlyArray<{ value: string; label: string; detail?: string }>>;
  /** Values offered while typing (e.g. the scripts of detected configurations). */
  suggestions?(configs: readonly RunConfig[], params: Readonly<Record<string, string>>): string[];
  required?: boolean;
  visible?(params: Readonly<Record<string, string>>): boolean;
  /**
   * An `output` field's text; for a `select`, the value it shows when that is worked out
   * from other params (with `set` writing them back).
   */
  value?(params: Readonly<Record<string, string>>): string;
  /** The params after choosing `value`, for a field that stands for other params (see `value`). */
  set?(value: string, params: Readonly<Record<string, string>>): Record<string, string>;
  /** Why a non-empty value is invalid, or null. */
  validate?(value: string, params: Readonly<Record<string, string>>): string | null;
  /** Shown under the control. */
  hint?: string;
  /** A text field holding a path: a button next to it picks a file or a directory (absolute path). */
  browse?: "file" | "directory" | ((params: Readonly<Record<string, string>>) => "file" | "directory");
}

export interface RunConfigFormProps {
  config: RunConfig;
  all: readonly RunConfig[];
  errors: Partial<Record<string, string>>;
  template?: boolean;
  onChange: (next: RunConfig) => void;
  onFormErrors?: (errors: Record<string, string>) => void;
}

export interface RunConfigTypeContribution {
  /** Stored as `RunConfig.kind`. */
  id: string;
  label: string;
  icon: string;
  description?: string;
  /** Parent node in "Add New Configuration" (e.g. `Docker`). */
  group?: string;
  /** Params of a new configuration (before templates apply). */
  defaults?: Readonly<Record<string, string>>;
  fields: readonly RunConfigTypeField[];
  /** Custom form component replacing the declarative `fields` (or the entire form when `customFormLayout === "full"`). */
  customForm?: ComponentType<RunConfigFormProps>;
  /** `"embedded"` keeps the Run on / Modify options / common fields; `"full"` replaces everything below Name. */
  customFormLayout?: "embedded" | "full";
  /**
   * What is launched for `params`; null when the type runs no process itself (Compound).
   * `stop`: a shell command line run on Stop before the process is signalled (`docker stop …`).
   * `setEnv`: environment variables the params set (`FLASK_APP`); `null` removes one they set before.
   */
  commandLine(params: Readonly<Record<string, string>>): {
    command: string;
    args: string[];
    cwd?: string | null;
    stop?: string | null;
    setEnv?: Readonly<Record<string, string | null>>;
  } | null;
  /** Params that reproduce a configuration made elsewhere (detection, older files); null when it doesn't fit. */
  paramsFrom?(config: RunConfig): Record<string, string> | null;
  /** The type's fields set the working directory (no separate field). */
  ownsWorkingDirectory?: boolean;
  /** The type's fields set environment variables (no separate field). */
  ownsEnvironment?: boolean;
  /** The type's form replaces the built-in Before launch tasks editor (API 1.21). */
  ownsBeforeLaunch?: boolean;
  /** Custom form may defer computing `command` until launch (`prepareLaunch`). */
  commandOptional?: boolean;
  /** "Emulate terminal in output console" applies (default true). */
  terminal?: boolean;
  /** Adjusts what is launched right before it starts (e.g. the environment selecting a Docker daemon). */
  prepareLaunch?(
    config: RunConfig,
    options?: { report?: (text: string, kind?: "system" | "stderr") => void },
  ): Promise<RunConfig>;
  /**
   * Called once the run's process ended with `code`. Docker uses it for what outlives the
   * command line: a detached container keeps running, so its log is shown in the Services
   * tool window instead of the finished Run console.
   */
  exited?(config: RunConfig, code: number | null): void;
  /**
   * Completes a configuration imported from another IDE's files (e.g. a server name resolved
   * to this machine's connection); `unmapped`: what it could not carry over, reported with the
   * import's ignored settings.
   */
  prepareImport?(config: RunConfig): Promise<{ config: RunConfig; unmapped?: string[] }>;
}

export const useRunConfigTypes = create<{ types: Map<string, RunConfigTypeContribution> }>(() => ({
  types: new Map(),
}));

export function registerRunConfigType(type: RunConfigTypeContribution): () => void {
  useRunConfigTypes.setState((s) => ({ types: new Map(s.types).set(type.id, type) }));
  return () =>
    useRunConfigTypes.setState((s) => {
      if (s.types.get(type.id) !== type) return s;
      const types = new Map(s.types);
      types.delete(type.id);
      return { types };
    });
}

/** Registered configuration types, by label. */
export function runConfigTypes(map = useRunConfigTypes.getState().types): RunConfigTypeContribution[] {
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
}

// ---------------------------------------------------------------------------
// Run Anything (⌃⌃) providers: features offer entries for the typed text
// (run configurations, `mvn …` / `gradle …` command lines) and may take over
// running a whole command line; anything else runs as a shell command.

export interface RunAnythingItem {
  /** Optional section within the provider; the shared `recent` id merges command histories. */
  group?: { id: string; label: string };
  /** Stable within the provider. */
  key: string;
  label: string;
  detail?: string;
  icon?: string;
  /** Text put in the field when the item is completed with Tab (default: label). */
  completion?: string;
  /** Whether Enter adds the label to command history (default: true; false for actions such as opening a project). */
  addToHistory?: boolean;
  run(): void | Promise<void>;
}

/**
 * Where a terminal command line was typed: its shell's folder, `PATH` and Python environment
 * (`VIRTUAL_ENV` / `CONDA_PREFIX`), as shell integration reports them at each prompt.
 */
export interface TerminalCommandContext {
  /** Absolute. */
  cwd: string;
  env: Readonly<Record<string, string>>;
}

export interface RunAnythingProvider {
  id: string;
  /** Group heading, e.g. "Run Configurations". */
  group: string;
  /** Lower first. */
  order?: number;
  /** Matching entries for the field's text (cheap, synchronous). */
  items(query: string): RunAnythingItem[];
  /**
   * Runs `line` when it belongs to this provider (`mvn clean`); false leaves it to the next one.
   * `terminal` is given for a line typed in the terminal: it runs as the shell would run it there.
   */
  execute?(line: string, terminal?: TerminalCommandContext): boolean | Promise<boolean>;
  /**
   * Whether `execute` runs `line` as a command this provider recognizes (cheap,
   * synchronous): Markdown offers run icons for such lines in code blocks, and the
   * terminal highlights them to run with the IDE. A provider that cannot run a
   * terminal's line from its folder declines it.
   */
  accepts?(line: string, terminal?: TerminalCommandContext): boolean;
  /**
   * For providers whose entries arrive later (a plugin's answer): `listener` is called when
   * `items` would return something new, so the open popup asks again. Returns the unsubscribe.
   */
  subscribe?(listener: () => void): () => void;
}

const runAnythingProviders = new Map<string, RunAnythingProvider>();

export function registerRunAnythingProvider(p: RunAnythingProvider): () => void {
  runAnythingProviders.set(p.id, p);
  return () => {
    if (runAnythingProviders.get(p.id) === p) runAnythingProviders.delete(p.id);
  };
}

/** Registered providers in order. */
export function runAnythingProviderList(): RunAnythingProvider[] {
  return [...runAnythingProviders.values()].sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id),
  );
}

export interface BuildCompletedEvent {
  kind: "compileFile" | BuildKind;
  file: string | null;
  system: string;
  userInitiated: boolean;
}

const buildCompletedListeners = new Set<(event: BuildCompletedEvent) => void>();

/** Subscribes to successful Build / Rebuild / Recompile completions across workbench features. */
export function onBuildCompleted(listener: (event: BuildCompletedEvent) => void): () => void {
  buildCompletedListeners.add(listener);
  return () => {
    buildCompletedListeners.delete(listener);
  };
}

/** Publishes a successful build completion to listeners (server deployment sync…). */
export function notifyBuildCompleted(event: BuildCompletedEvent): void {
  notifyEach(buildCompletedListeners, (listener) => listener(event), "build completed");
}

type LaunchBuildFollowerFactory = (
  request: RequestId,
  title: string,
  report?: (text: string, kind?: "system" | "stderr") => void,
) => JavaBuildFollower;

let launchBuildFollower: LaunchBuildFollowerFactory | null = null;

/** The build feature's follower of a launch's build (status bar, Build window, console report). */
export function registerLaunchBuildFollower(factory: LaunchBuildFollowerFactory): () => void {
  launchBuildFollower = factory;
  return () => {
    if (launchBuildFollower === factory) launchBuildFollower = null;
  };
}

export function followLaunchBuild(
  request: RequestId,
  title: string,
  report?: (text: string, kind?: "system" | "stderr") => void,
): JavaBuildFollower {
  return (
    launchBuildFollower?.(request, title, report) ?? {
      onEvent() {},
      finish() {},
    }
  );
}
