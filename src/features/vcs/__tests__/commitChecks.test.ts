import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommitOptions, FileStatus } from "@/bindings";
import type { CommitSelection } from "@/platform/commitSelection";
import { commands } from "@/platform/ipc";
import { badFileName, installCommitChecks, runCommitChecks } from "../commitChecks";
import { getCommitChecks, registerCommitCheck, type CommitCheck } from "../commitCheckRegistry";
import { useVcs } from "../store";

const disposers: Array<() => void> = [];
const file: FileStatus = {
  path: "/p/a.ts",
  relPath: "a.ts",
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
};
const selection = (options: Partial<CommitOptions> = {}): CommitSelection => ({
  revision: 1,
  message: "Changes",
  amend: options.amend ?? false,
  repositories: [{ root: "/p", options: { amend: false, signOff: false, author: null, runHooks: true, ...options } }],
});
const prepare = async () => selection();

afterEach(() => {
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
});

describe("badFileName", () => {
  const root = "/repo";

  it("flags names reserved on Windows, with or without an extension", () => {
    expect(badFileName(["/repo/src/con.ts"], root)).toEqual({ name: "con.ts", kind: "reserved" });
    expect(badFileName(["/repo/LPT1/a.txt"], root)).toEqual({ name: "LPT1", kind: "reserved" });
  });

  it("flags characters Windows rejects", () => {
    expect(badFileName(["/repo/docs/what?.md"], root)).toEqual({ name: "what?.md", kind: "char" });
    expect(badFileName(["/repo/a:b"], root)).toEqual({ name: "a:b", kind: "char" });
  });

  it("accepts ordinary names, including ones that merely contain a reserved word", () => {
    expect(badFileName(["/repo/src/console.ts", "/repo/com10.txt", "/repo/.auxrc"], root)).toBeNull();
  });
});

describe("the commit check registry", () => {
  const register = (id: string, order: CommitCheck["order"], run: CommitCheck["run"]) =>
    disposers.push(registerCommitCheck({ id, title: id, order, run }));

  it("runs checks by order, then id", async () => {
    const seen: string[] = [];
    const record = (id: string) => {
      seen.push(id);
      return null;
    };
    register("vcs.z", 20, () => record("vcs.z"));
    register("vcs.b", 10, () => record("vcs.b"));
    register("vcs.a", 10, () => record("vcs.a"));
    register("vcs.early", undefined, () => record("vcs.early"));

    expect(getCommitChecks().map((check) => check.id)).toEqual(["vcs.early", "vcs.a", "vcs.b", "vcs.z"]);
    await runCommitChecks([], false, prepare);
    expect(seen).toEqual(["vcs.early", "vcs.a", "vcs.b", "vcs.z"]);
  });

  it("blocks the commit on an error", async () => {
    register("vcs.error", 1, () => ({ severity: "error", text: "Fix this first" }));
    const run = await runCommitChecks([file], false, prepare);
    expect(run.blocked).toBe(true);
    expect(run.problems).toMatchObject([{ title: "vcs.error", text: "Fix this first" }]);
  });

  it("does not block the commit on a warning", async () => {
    register("vcs.warning", 1, () => ({ severity: "warning", text: "Worth a look" }));
    const run = await runCommitChecks([file], false, prepare);
    expect(run.blocked).toBe(false);
    expect(run.problems).toMatchObject([{ title: "vcs.warning", text: "Worth a look" }]);
  });

  it("offers the result's fix in the commit panel, and runs it", async () => {
    const fix = vi.fn();
    register("vcs.fix", 1, () => ({
      severity: "warning",
      text: "Something to review",
      fix: { label: "Review", run: fix },
    }));
    const run = await runCommitChecks([], false, prepare);
    expect(run.problems[0]!.details).toMatchObject({ label: "Review" });
    run.problems[0]!.details!.run();
    expect(fix).toHaveBeenCalledOnce();
  });

  it("reports a check that throws as an error instead of breaking the commit", async () => {
    register("vcs.broken", 1, () => {
      throw new Error("boom");
    });
    const run = await runCommitChecks([], false, prepare);
    expect(run.blocked).toBe(true);
    expect(run.problems).toMatchObject([{ title: "vcs.broken", text: "The check could not run: boom" }]);
  });
});

describe("commit target checks", () => {
  const worker = "/p/worker";
  const workerFile = { ...file, path: worker + "/b.ts", relPath: "b.ts" };
  const pending = (root: string) => {
    const draft = selection();
    return { ...draft, repositories: [{ ...draft.repositories[0]!, root }] };
  };

  function setup(interactiveRebase = false, operation?: string) {
    const previous = useVcs.getState();
    useVcs.setState({
      root: "/p",
      repo: "/p",
      roots: ["/p", worker],
      operations: operation ? { [worker]: operation } : {},
      heads: {
        "/p": { head: "main", headCommit: "main-id" },
        [worker]: { head: null, headCommit: "worker-id", interactiveRebase },
      },
    });
    const large = vi.spyOn(commands, "vcsCommitLargeFiles").mockResolvedValue({ status: "ok", data: [] });
    const crlf = vi.spyOn(commands, "vcsCommitCrlfPaths").mockResolvedValue({ status: "ok", data: [] });
    disposers.push(
      () => useVcs.setState(previous, true),
      installCommitChecks(),
      () => large.mockRestore(),
      () => crlf.mockRestore(),
    );
  }

  it("warns for a selected detached repository even when the toolbar shows a different branch", async () => {
    setup();
    const result = await runCommitChecks([workerFile], false, async () => pending(worker));
    expect(result).toMatchObject({
      blocked: true,
      problems: [
        {
          title: "Commit in detached HEAD",
          text: "worker is in detached HEAD. Create a branch to keep new commits.",
          details: { label: "More about detached HEAD" },
        },
      ],
    });
    expect(await runCommitChecks([file], false, async () => pending("/p"))).toEqual({ blocked: false, problems: [] });
  });

  it("warns during a regular rebase and permits commits at interactive edit stops", async () => {
    setup(false, "rebase");
    const run = () => runCommitChecks([workerFile], false, async () => pending(worker));
    expect(await run()).toMatchObject({
      blocked: true,
      problems: [{ title: "Commit during rebase", details: { label: "More about Git rebase" } }],
    });
    const { heads } = useVcs.getState();
    useVcs.setState({ heads: { ...heads, [worker]: { ...heads[worker]!, interactiveRebase: true } } });
    expect(await run()).toEqual({ blocked: false, problems: [] });
  });
});
