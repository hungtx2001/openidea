import type { ComponentType } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const steps = vi.hoisted(() => [] as Array<[string, () => unknown]>);
const activateDiffLsp = vi.hoisted(() => () => () => {});

vi.mock("./windowBoot", () => ({
  activateList: (_window: string, list: Array<[string, () => unknown]>) => steps.push(...list),
}));
vi.mock("./editor/lsp", () => ({ activateDiffLsp }));
vi.mock("./platform/keymap", () => ({ installKeyboardDispatcher: () => {} }));

// Every window without the workbench whose diff panes show a file's working copy: without the
// LSP diff add-ons those panes lose semantic colours, quick docs and ⌘-click navigation.
type Boot = (parent: string) => ComponentType;
let boots: Record<"diff" | "comparison", Boot>;

describe("windows showing diffs", () => {
  beforeAll(async () => {
    const [diff, comparison] = await Promise.all([import("./diffWindowBoot"), import("./comparisonWindowBoot")]);
    boots = {
      diff: diff.bootDiffWindow,
      comparison: comparison.bootComparisonWindow,
    };
  }, 60_000);
  beforeEach(() => void steps.splice(0));

  it.each(["diff", "comparison"] as const)("%s window starts the diff panes' language features", (name) => {
    boots[name]("main");
    expect(steps.map(([, run]) => run)).toContain(activateDiffLsp);
  });
});
