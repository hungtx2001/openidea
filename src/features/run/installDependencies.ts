/**
 * One item in the context menus of a package manifest (project view, editor, editor tab) that installs its
 * dependencies, through its ecosystem's action: `package.json` the detected Node.js package
 * manager, `composer.json` Composer, Python manifests pip / uv / Poetry / PDM / Pipenv, .NET
 * projects and solutions `dotnet restore`, `go.mod` `go mod download`, `Podfile` `pod install`.
 * Those features leave the item out of their own menu groups.
 */
import type { RunConfig } from "@/platform/ipc";
import { notifications, type MenuGroupContext } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

const PYTHON_MANIFEST = /^(?:requirements[^/]*\.txt|pyproject\.toml|Pipfile)$/;

/** The install action for the manifest at `path` in the project at `root`, `null` for other files and installed packages. */
export function installAction(path: string, root = ""): string | null {
  const rel = root && path.startsWith(`${root}/`) ? path.slice(root.length) : path;
  if (/\/(?:node_modules|vendor|site-packages)\//.test(rel)) return null;
  const name = baseName(path);
  if (name === "package.json") return "npm.install";
  if (name === "composer.json") return "php.composerInstall";
  if (PYTHON_MANIFEST.test(name)) return "python.installDependencies";
  if (/\.(?:(?:cs|fs|vb)proj|slnx?)$/i.test(name)) return "dotnet.restore";
  if (name === "go.mod") return "go.mod.download";
  if (name === "Podfile") return "cocoapods.install";
  return null;
}

export function installDependenciesMenu(ctx: MenuGroupContext, root = ""): MenuItem[] {
  const path = ctx.paths.length === 1 && !ctx.dirs?.[0] ? ctx.paths[0]! : null;
  const action = path ? installAction(path, root) : null;
  return action ? [{ kind: "action", action, arg: path }] : [];
}

/** The interpreter a Python manifest installs into, and whether it has pip (else `uv pip` installs into it). */
export interface PythonTarget {
  python: string;
  pip: boolean;
}

/**
 * How the Python manifest at `path` installs: `files` are the names in its folder, `pyproject`
 * its `pyproject.toml` text. A lockfile picks the tool that wrote it; requirements files and
 * plain projects install with pip into `target`. `null` for a `pyproject.toml` with no project.
 */
export function pythonInstallConfig(
  path: string,
  files: ReadonlySet<string>,
  pyproject: string | null,
  target: PythonTarget,
): RunConfig | null {
  const name = baseName(path);
  const run = (kind: string, command: string, args: string[], label: string): RunConfig => ({
    id: `python:install:${path}`,
    name: label,
    kind,
    command,
    args,
    cwd: dirOf(path),
    env: {},
    detected: true,
    isTest: false,
  });
  // uv, Poetry and PDM keep their own environments (a `python` kind would swap them for the interpreter).
  const tool = (command: string, ...args: string[]) => run("shell", command, args, [command, ...args].join(" "));
  const pip = (...args: string[]) =>
    target.pip
      ? run("python", target.python, ["-m", "pip", "install", ...args], ["pip install", ...args].join(" "))
      : run(
          "shell",
          "uv",
          ["pip", "install", "--python", target.python, ...args],
          ["uv pip install", ...args].join(" "),
        );
  if (name === "Pipfile") return tool("pipenv", "install");
  if (name !== "pyproject.toml") return pip("-r", name);
  if (files.has("uv.lock")) return tool("uv", "sync");
  if (files.has("poetry.lock")) return tool("poetry", "install");
  if (files.has("pdm.lock")) return tool("pdm", "install");
  const table = (t: string) => new RegExp(`^\\[${t.replace(".", "\\.")}[\\].]`, "m").test(pyproject ?? "");
  if (table("tool.poetry")) return tool("poetry", "install");
  if (table("tool.pdm")) return tool("pdm", "install");
  if (table("tool.uv")) return tool("uv", "sync");
  // Installs the project and its dependencies into the interpreter; a tools-only `pyproject.toml` has none.
  return table("project") ? pip("-e", ".") : null;
}

/** An install that cannot start (Restricted Mode, a missing tool) says so instead of failing silently. */
export function notifyInstallFailure(e: unknown) {
  notifications().notify({
    group: "run",
    level: "error",
    title: "Cannot install dependencies",
    body: e instanceof Error ? e.message : String((e as { message?: unknown })?.message ?? e),
  });
}
