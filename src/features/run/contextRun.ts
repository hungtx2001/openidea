/**
 * Running the context (IDEA's "Run '<name>'" / "Modify Run Configuration…"):
 * ⌃⇧R, the editor, project view and editor tab context menus and the run gutter
 * all go through `produceContext`, then the produced configuration is adopted as
 * the selected temporary configuration.
 */
import { activeEditor } from "@/editor/api";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { effectiveContentRoots, validateProjectStructure } from "@/platform/languageSettings";
import { useBuildModel } from "@/platform/buildModel";
import { isVirtualUri } from "@/platform/virtualDocs";
import { showContextMenu, type MenuItem } from "@/ui";
import {
  maybeEditorService,
  notifications,
  type ContextMenuId,
  type MenuGroupContext,
} from "@/workbench/contributions";
import {
  neededTools,
  OPTIMISTIC,
  produceContext,
  produceContextChoices,
  produceDirectory,
  produceFuzz,
  scriptLanguage,
  type ContextInput,
  type Produced,
  hasRelativeImports,
} from "./producers";
import { scriptEntries, scriptMenuItems, type ScriptEntry } from "./npmGutter";
import { goModulePath, loadGoModules } from "./goModules";
import { isPythonPackage, loadPythonPackages } from "./pythonPackages";
import { toolEnv } from "./runtimes";
import { adoptTemporary, loadConfigs, modifyTemporary, startRun, useRun } from "./store";
import { tx } from "@/platform/i18n";

const CONTENT_LIMIT = 400_000;

async function ensureConfigs() {
  if (!useRun.getState().loaded) await loadConfigs();
}

/** The focused editor's file, text and caret line. */
/** Attached projects, Project Structure content roots and external Gradle modules. */
export function projectContentRoots(): string[] {
  const { project, settings } = useProject.getState();
  const own = effectiveContentRoots(validateProjectStructure(settings?.projectStructure));
  // The build model keeps the folders of modules outside the project absolute.
  const gradle = (useBuildModel.getState().model?.gradle ?? [])
    .flatMap((g) => g.projects)
    .map((p) => p.dir)
    .filter((d) => isAbsolute(d));
  return [...new Set([...(project?.workspace?.projects ?? []), ...own, ...gradle])];
}

const isAbsolute = (p: string) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);

/**
 * The project side of every run input (editor, gutter, menus, actions): built in one place
 * so no entry point runs a project file as a stray one.
 */
export function projectContext(): Pick<ContextInput, "root" | "configs" | "goModule" | "contentRoots"> {
  return {
    root: useProject.getState().project?.root ?? null,
    configs: useRun.getState().configs,
    goModule: goModulePath,
    contentRoots: projectContentRoots(),
  };
}

export function editorInput(): ContextInput | null {
  const path = maybeEditorService()?.activePath() ?? activeEditor()?.ctx.path ?? null;
  if (!path || isVirtualUri(path)) return null;
  const editor = activeEditor();
  const same = editor && editor.ctx.path === path;
  const state = same ? editor.view.state : null;
  return {
    ...projectContext(),
    path,
    content: state ? state.doc.sliceString(0, CONTENT_LIMIT) : undefined,
    line: state ? state.doc.lineAt(state.selection.main.head).number - 1 : undefined,
  };
}

/** Production with the runtimes looked up (launches, Modify Run Configuration…). */
export async function produceResolved(input: ContextInput, dir = false): Promise<Produced | null> {
  const configs = useRun.getState().configs;
  if (dir || /\.go$/.test(input.path)) await loadGoModules(input.root, configs);
  if (dir) return produceDirectory({ ...input, goModule: goModulePath });
  if (/\.py$/.test(input.path) && hasRelativeImports(input.content)) await loadPythonPackages(input.path);
  const fresh = { ...input, configs, goModule: goModulePath, pythonPackage: isPythonPackage };
  const named = produceContext(fresh, OPTIMISTIC);
  if (!named) return null;
  // Project configurations (tests, cargo, gradle…) need no runtime lookup.
  if (named.config && !named.config.id.startsWith("context:file:")) return named;
  const lang = scriptLanguage(input.path, input.content);
  const env = await toolEnv(
    neededTools(fresh),
    input.path,
    fresh.root,
    lang === "python" || lang === "shebang",
    lang === "php" || lang === "shebang",
  );
  return produceContext(fresh, env);
}

function reportMissing(p: Produced) {
  if (!p.missing) return;
  notifications().notify({
    group: "run",
    level: "warning",
    title: p.missing.title,
    body: p.missing.body,
    key: "run-context-missing",
  });
}

/** Runs a production (adopting it as the selected temporary configuration). */
export async function launchProduced(p: Produced): Promise<void> {
  if (p.missing || !p.config) {
    reportMissing(p);
    return;
  }
  await startRun(adoptTemporary(p.config));
}

/** ⌃⇧R: the innermost context at the caret of the active editor; reads the file when it has no text yet (`#!` lines, `package main`, `fn main`…). */
async function withContent<T extends ContextInput & { dir?: boolean }>(input: T): Promise<T> {
  if (input.content !== undefined || input.dir || !isTauri() || isVirtualUri(input.path)) return input;
  try {
    return { ...input, content: (await call(commands.fsReadText(input.path))).slice(0, CONTENT_LIMIT) };
  } catch {
    return input;
  }
}

export async function runContextAction(arg?: unknown): Promise<boolean> {
  await ensureConfigs();
  const target = await withArgContent(arg);
  const input = target ?? editorInput();
  if (!input) return false;
  const dir = target?.dir ?? false;
  const choices = dir
    ? []
    : produceContextChoices({ ...input, configs: useRun.getState().configs, goModule: goModulePath }, OPTIMISTIC);
  if (choices.length > 1) {
    // Several test configurations match equally well: like IDEA, let the user choose.
    showContextMenu(chooserPoint(target === null), choiceItems(choices));
    return true;
  }
  const p = await produceResolved(input, dir);
  if (!p) return false;
  await launchProduced(p);
  return true;
}

/** Menu entries for each of several productions: "Run '<name>'" with the configuration it derives from. */
export function choiceItems(choices: readonly Produced[]): MenuItem[] {
  return [
    { kind: "header", label: "Choose configuration to run" },
    ...choices.map((p): MenuItem => ({
      label: tx`Run '${p.name}'`,
      preserveLabelEnd: true,
      verbatim: true,
      icon: "run",
      shortcut: p.detail,
      run: () => void launchProduced(p),
    })),
  ];
}

/** Below the caret for the editor context, else the middle of the window. */
function chooserPoint(fromEditor: boolean): { x: number; y: number } {
  const editor = fromEditor ? activeEditor() : null;
  const caret = editor?.view.coordsAtPos(editor.view.state.selection.main.head);
  if (caret) return { x: caret.left, y: caret.bottom + 2 };
  return { x: Math.round(window.innerWidth / 2 - 120), y: Math.round(window.innerHeight / 3) };
}

/** "Run '<FuzzXxx>' with Fuzzing" at a Go fuzz target: `go test -fuzz` until it is stopped or fails. */
export function fuzzItems(input: ContextInput, context: ContextArg): MenuItem[] {
  const p = produceFuzz(input, OPTIMISTIC);
  return p ? [{ label: tx`Run '${p.name}' with Fuzzing`, icon: "run", run: () => void fuzzContext(context) }] : [];
}

async function fuzzContext(arg: ContextArg): Promise<void> {
  await ensureConfigs();
  const input = await withArgContent(arg);
  if (!input) return;
  await loadGoModules(input.root, useRun.getState().configs);
  const p = produceFuzz({ ...input, configs: useRun.getState().configs, goModule: goModulePath }, OPTIMISTIC);
  if (p) await launchProduced(p);
}

export interface ContextArg {
  path: string;
  line?: number;
  dir?: boolean;
  content?: string;
}

async function withArgContent(arg: unknown) {
  const target = contextArg(arg);
  return target ? withContent(target) : null;
}

function contextArg(arg: unknown): (ContextInput & { dir?: boolean }) | null {
  if (!arg || typeof arg !== "object" || typeof (arg as ContextArg).path !== "string") return null;
  const a = arg as ContextArg;
  const editor = activeEditor();
  const state = editor && editor.ctx.path === a.path ? editor.view.state : null;
  return {
    ...projectContext(),
    path: a.path,
    dir: a.dir,
    content: a.content ?? state?.doc.sliceString(0, CONTENT_LIMIT) ?? peekContent(a.path),
    line: a.line,
  };
}

/** "Modify Run Configuration…": the would-be configuration in Edit Configurations. */
export async function modifyContext(arg?: unknown): Promise<void> {
  await ensureConfigs();
  const target = await withArgContent(arg);
  const input = target ?? editorInput();
  if (!input) return;
  const p = await produceResolved(input, target?.dir ?? false);
  if (!p) return;
  if (!p.config) {
    reportMissing(p);
    return;
  }
  modifyTemporary(p.config);
}

// ---------------------------------------------------------------------------
// Context menus

/** File text read for the project view menu (files not open in an editor). */
const peeked = new Map<string, { at: number; text: string }>();
const PEEK_TTL = 10_000;

function peekContent(path: string): string | undefined {
  const hit = peeked.get(path);
  return hit && Date.now() - hit.at < PEEK_TTL ? hit.text : undefined;
}

/** Whether the file's runnability depends on its text (`package main`, `fn main`, `#!`…). */
function needsContent(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  // Python: a module with docstring examples runs its doctests.
  return /\.(go|rs|java|kt|c|cpp|cc|cxx|zig|py)$/.test(name) || !name.includes(".");
}

export async function prepareMenu(_menu: ContextMenuId, ctx: MenuGroupContext): Promise<void> {
  if (ctx.paths.length !== 1) return;
  const path = ctx.paths[0]!;
  if (ctx.dirs?.[0] || /\.go$/.test(path))
    await loadGoModules(useProject.getState().project?.root ?? null, useRun.getState().configs).catch(() => {});
  if (ctx.text !== undefined || ctx.dirs?.[0]) return;
  if (!needsContent(path) || peekContent(path) !== undefined || !isTauri() || isVirtualUri(path)) return;
  const text = await call(commands.fsReadText(path));
  peeked.set(path, { at: Date.now(), text: text.slice(0, CONTENT_LIMIT) });
}

/** Run for a `package.json` script line, through `scriptMenuItems`. */
function npmScriptItems(entry: ScriptEntry, path: string, content: string): MenuItem[] {
  const run = async () => {
    const items = await scriptMenuItems(entry, path, content);
    const item = items[0];
    if (item && "run" in item) item.run?.();
  };
  return [{ label: tx`Run '${entry.name}'`, icon: "run", run: () => void run() }];
}

/** The run group of a context menu: Run '<name>', Modify Run Configuration…. */
export function contextMenuItems(menu: ContextMenuId, ctx: MenuGroupContext): MenuItem[] {
  if (ctx.paths.length !== 1) return [];
  const path = ctx.paths[0]!;
  if (isVirtualUri(path)) return [];
  const root = useProject.getState().project?.root ?? null;
  if (!root) return [];
  const dir = !!ctx.dirs?.[0];
  const content = ctx.text ?? peekContent(path);
  const line = menu === "editor" ? ctx.line : undefined;
  // A `package.json` script line runs that script.
  if (!dir && /(^|\/)package\.json$/.test(path) && content !== undefined && line !== undefined) {
    const entry = scriptEntries(content.slice(0, CONTENT_LIMIT)).find((e) => e.line === line);
    if (entry) return npmScriptItems(entry, path, content);
  }
  const input: ContextInput = {
    ...projectContext(),
    root,
    path,
    content: content?.slice(0, CONTENT_LIMIT),
    line,
  };
  const p = dir ? produceDirectory(input) : produceContext(input, OPTIMISTIC);
  if (!p) return [];
  const arg: ContextArg = { path, line, dir, content: dir ? undefined : input.content };
  return [
    { kind: "action", action: "run.runContext", arg, label: tx`Run '${p.name}'`, icon: "run" },
    {
      label: "More Run Options",
      submenu: [
        ...fuzzItems(input, arg),
        { kind: "action", action: "run.modifyContext", arg, label: "Modify Run Configuration…", icon: "edit" },
      ],
    },
  ];
}
