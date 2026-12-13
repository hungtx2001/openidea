import { describe, expect, it } from "vitest";
import { intellijMacos } from "./intellij-macos";
import { intellijWindows } from "./intellij-windows";
import { vscodeMacos } from "./vscode-macos";

/** IDEA's NewElement (⌘N / Alt+Insert) and NewElementSamePlace (⌃⌥N / Ctrl+Alt+Insert). */
describe("New keymap", () => {
  it("binds New in This Directory like IDEA", () => {
    expect(intellijMacos["project.newInThisDirectory"]).toEqual(["Ctrl+Alt+N"]);
    expect(intellijWindows["project.newInThisDirectory"]).toEqual(["Ctrl+Alt+Insert"]);
    expect(vscodeMacos["project.newInThisDirectory"]).toEqual([]);
  });

  it.each([intellijMacos, intellijWindows])("binds the New File key", (km) => {
    expect(km["project.newFile"]).toHaveLength(1);
  });
});
