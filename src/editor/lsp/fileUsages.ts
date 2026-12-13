/**
 * Find Usages on a file: references to the file's top-level symbols from other files, its
 * imports (vtsls' file references), and for a Vue single-file component the usages of the name
 * each import gives it — its template tags and script references (Show component usages).
 */
import { Channel } from "@tauri-apps/api/core";
import type { Location, OutlineItem } from "@/bindings";
import { IpcError, call, commands, isCancelled, isTauri, nextRequestId } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { basename } from "@/platform/project";
import { editorsFor } from "@/editor/api";
import { notifications } from "@/workbench/contributions";
import { isUnavailable, lspRequest } from "@/editor/lsp/lsp";

const cancelled = () => new IpcError({ kind: "cancelled", message: "cancelled" });

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Runs `fn` on `path`'s document and text: its open editor's, or one opened for the call. */
export async function withDocText<T>(path: string, fn: (doc: number, text: string) => Promise<T>): Promise<T> {
  const open = editorsFor(path)[0];
  if (open) return fn(open.ctx.doc, open.view.state.doc.toString());
  const info = await lspRequest(() => commands.docOpen(path));
  try {
    return await fn(info.id, info.text);
  } finally {
    void commands.docClose(info.id);
  }
}

/** The default import binding written before a module specifier: `import Name from` / `import Name, { … } from`. */
const DEFAULT_IMPORT = /\bimport\s+(?:type\s+)?([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:,\s*\{[^}]*\}\s*)?from\s*['"`]?$/u;

/**
 * The name `textBefore` (a line up to an import's module specifier, or into its quotes as
 * tsserver's ranges start) gives the default import, and its column.
 */
export function defaultImportName(textBefore: string): { name: string; col: number } | null {
  const m = DEFAULT_IMPORT.exec(textBefore);
  if (!m) return null;
  return { name: m[1]!, col: m.index + m[0].indexOf(m[1]!, "import".length) };
}

/** The imports of `path` in other files (`doc`: its document, when already open); null when no language server can tell. */
export async function fileImports(path: string, doc?: number): Promise<Location[] | null> {
  const search = (doc: number) => lspRequest(() => commands.lspFileReferences(nextRequestId(), doc));
  try {
    return await (doc === undefined ? withDocText(path, search) : search(doc));
  } catch (e) {
    if (isUnavailable(e)) return null;
    throw e;
  }
}

const key = (l: Location) => `${l.path}:${l.range.start.line}:${l.range.start.col}`;

/**
 * The usages of the file `path` in other files: its imports, and for a `.vue` component the
 * references to the name each default import binds (the component's tags in templates). Null
 * when no language server can tell. `doc`: `path`'s document, when already open.
 */
export async function fileReferenceUsages(
  path: string,
  signal?: AbortSignal,
  doc?: number,
): Promise<Location[] | null> {
  const imports = await fileImports(path, doc);
  if (!imports) return null;
  const found = new Map<string, Location>();
  for (const imp of imports) {
    if (imp.path === path) continue;
    found.set(key(imp), imp);
  }
  if (!path.endsWith(".vue")) return [...found.values()];
  const importLines = new Set(imports.map((l) => `${l.path}:${l.range.start.line}`));
  for (const imp of imports) {
    if (signal?.aborted || imp.path === path) break;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one importing file at a time
      await withDocText(imp.path, async (doc, text) => {
        const line = text.split("\n")[imp.range.start.line] ?? "";
        const binding = defaultImportName(line.slice(0, imp.range.start.col));
        if (!binding) return;
        const { locations } = await lspRequest(() =>
          commands.lspReferences(
            nextRequestId(),
            doc,
            { line: imp.range.start.line, col: binding.col },
            false,
            false,
            false,
            new Channel(),
          ),
        );
        // An import's own binding is on the import's line, already listed (the search follows the
        // component into the other files that import it, so check every import).
        for (const l of locations)
          if (l.path !== path && !importLines.has(`${l.path}:${l.range.start.line}`)) found.set(key(l), l);
      });
    } catch {
      // An importing file the server can't search keeps just its import.
    }
  }
  return [...found.values()];
}

export type FileUsages =
  | { status: "ok"; usages: Location[] }
  /** The language server can't tell (none running, no document symbols…). */
  | { status: "unsupported"; reason: string };

/** At most this many symbols per file are searched. */
const MAX_SYMBOLS = 60;

/**
 * The symbols a file declares at its top level. Packages and namespaces are shared
 * with other files (IDEA searches a Java file's classes, not its package), so their
 * members stand in for them.
 */
function declaredSymbols(items: readonly OutlineItem[]): OutlineItem[] {
  return items.flatMap((it) =>
    it.kind === "package" || it.kind === "namespace" ? declaredSymbols(it.children) : [it],
  );
}

/**
 * References from outside `paths` to the symbols the files declare ({@link declaredSymbols}), and
 * the files' own usages: their imports, a Vue component's tags ({@link fileReferenceUsages}).
 * Unsupported when no reference search could run for any of them.
 */
export async function fileUsages(paths: readonly string[], signal?: AbortSignal): Promise<FileUsages> {
  if (!isTauri()) return { status: "unsupported", reason: "No language server available" };
  const deleted = new Set(paths);
  const found = new Map<string, Location>();
  let searched = false;
  let reason = "No language server supports usage search for these files";
  for (const path of paths) {
    if (signal?.aborted) throw cancelled();
    try {
      // oxlint-disable-next-line no-await-in-loop -- paths are searched in order; cancellation is checked per path
      await withDocText(path, async (doc) => {
        try {
          const usages = await fileReferenceUsages(path, signal, doc);
          if (usages) {
            searched = true;
            for (const r of usages)
              if (!deleted.has(r.path)) found.set(`${r.path}:${r.range.start.line}:${r.range.start.col}`, r);
          }
        } catch (e) {
          if (isCancelled(e)) throw e;
        }
        const outline = await call(commands.docOutline(doc));
        for (const item of declaredSymbols(outline).slice(0, MAX_SYMBOLS)) {
          if (signal?.aborted) return;
          let refs: Location[];
          try {
            // Every symbol of every file: the server's own scope (a project search each would be too slow).
            // oxlint-disable-next-line no-await-in-loop -- symbols searched in order; searched/reason/found are shared
            const searchedRefs = await lspRequest(() =>
              commands.lspReferences(
                nextRequestId(),
                doc,
                item.selection_range.start,
                false,
                false,
                false,
                new Channel(),
              ),
            );
            refs = searchedRefs.locations;
          } catch (e) {
            if (isUnavailable(e)) {
              reason = errorText(e);
              return;
            }
            continue;
          }
          searched = true;
          for (const r of refs) {
            if (deleted.has(r.path)) continue;
            found.set(`${r.path}:${r.range.start.line}:${r.range.start.col}`, r);
          }
        }
      });
    } catch (e) {
      if (isCancelled(e)) throw e;
      reason = errorText(e);
    }
  }
  if (signal?.aborted) throw cancelled();
  return searched ? { status: "ok", usages: [...found.values()] } : { status: "unsupported", reason };
}

/** Opens the Find Usages tool window with `usages` (code-insight's `find.showUsageResults`). */
function viewUsages(symbol: string, usages: readonly Location[]) {
  void executeAction("find.showUsageResults", { symbol, locations: usages });
}

/**
 * Find Usages (⌥F7) on a file, from the project view or a Vue component's Show component usages:
 * the usages panel, or a notice when there are none or no server can tell.
 */
export async function showFileUsages(path: string): Promise<void> {
  const name = basename(path);
  let result;
  try {
    result = await fileUsages([path]);
  } catch (e) {
    notifications().notify({ level: "error", title: `Cannot find usages of '${name}'`, body: errorText(e) });
    return;
  }
  if (result.status !== "ok")
    notifications().notify({
      level: "info",
      title: `Cannot find usages of '${name}'`,
      body: result.reason,
      group: "search",
    });
  else if (!result.usages.length)
    notifications().notify({ level: "info", title: `No usages of '${name}' found`, group: "search" });
  else viewUsages(name, result.usages);
}
