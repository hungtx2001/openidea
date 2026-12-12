import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { matchActions } from "@/features/search/everywhere/model";
import { allActions, executeAction, getAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { parseIdeaKeymap } from "@/platform/ideaKeymap";
import { normalizeBinding, PRESETS, useKeymap } from "@/platform/keymap";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { intellijWindows } from "@/platform/keymaps/intellij-windows";
import { useProject } from "@/platform/project";
import { registerEditorActions } from "./actions";
import { stickySelectionField } from "./cm/stickySelection";
import { visibleGoalColumns } from "./cm/verticalMotion";

const resolveActionId = (id: string) => IDEA_ACTIONS[id] ?? id;

const ACTIONS = [
  ["editor.up", "EditorUp", "Move Caret Up"],
  ["editor.down", "EditorDown", "Move Caret Down"],
  ["editor.left", "EditorLeft", "Move Caret Left"],
  ["editor.right", "EditorRight", "Move Caret Right"],
  ["editor.lineStart", "EditorLineStart", "Move Caret to Line Start"],
  ["editor.lineEnd", "EditorLineEnd", "Move Caret to Line End"],
  ["editor.upWithSelection", "EditorUpWithSelection", "Move Caret Up with Selection"],
  ["editor.downWithSelection", "EditorDownWithSelection", "Move Caret Down with Selection"],
  ["editor.leftWithSelection", "EditorLeftWithSelection", "Move Caret Left with Selection"],
  ["editor.rightWithSelection", "EditorRightWithSelection", "Move Caret Right with Selection"],
  ["editor.lineStartWithSelection", "EditorLineStartWithSelection", "Move Caret to Line Start with Selection"],
  ["editor.lineEndWithSelection", "EditorLineEndWithSelection", "Move Caret to Line End with Selection"],
] as const;

const VISUAL_STUDIO_CARET_BINDINGS: Record<string, Record<string, string[]>> = {
  "visualstudio-macos": {
    "editor.leftWithSelection": ["Shift+Left", "Ctrl+Shift+Left"],
    "editor.rightWithSelection": ["Shift+Right", "Ctrl+Shift+Right"],
  },
  "visualstudio-windows": {
    "editor.leftWithSelection": ["Shift+Left", "Alt+Shift+Left"],
    "editor.rightWithSelection": ["Shift+Right", "Alt+Shift+Right"],
  },
  "resharper-macos": {
    "editor.leftWithSelection": ["Shift+Left", "Ctrl+Shift+Left"],
    "editor.rightWithSelection": ["Shift+Right", "Ctrl+Shift+Right"],
  },
  "resharper-windows": {
    "editor.leftWithSelection": ["Shift+Left", "Alt+Shift+Left"],
    "editor.rightWithSelection": ["Shift+Right", "Alt+Shift+Right"],
  },
};

const TEXT_ACTIONS = [
  ["editor.textStart", "EditorTextStart", "Move Caret to Text Start"],
  ["editor.textEnd", "EditorTextEnd", "Move Caret to Text End"],
  ["editor.textStartWithSelection", "EditorTextStartWithSelection", "Move Caret to Text Start with Selection"],
  ["editor.textEndWithSelection", "EditorTextEndWithSelection", "Move Caret to Text End with Selection"],
] as const;

let dispose: () => void;
let uninstall: (() => void) | null = null;
const views: EditorView[] = [];
const initialKeymap = useKeymap.getState();
const initialSettings = useProject.getState().settings;

function makeView(doc: string, anchor: number, head = anchor, readOnly = false): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.range(anchor, head),
      extensions: [visibleGoalColumns, stickySelectionField, ...(readOnly ? [EditorState.readOnly.of(true)] : [])],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

beforeEach(() => {
  dispose = registerEditorActions();
  useContextKeys.setState({ textEditorActive: true, editorTextFocus: true }, true);
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  dispose();
  while (views.length) {
    const v = views.pop()!;
    v.destroy();
    v.dom.remove();
  }
  useContextKeys.setState({}, true);
  useKeymap.setState({
    preset: initialKeymap.preset,
    overrides: initialKeymap.overrides,
  });
  useProject.setState({ settings: initialSettings });
  _resetI18nForTests();
});

describe("Caret movement actions", () => {
  it("registers all 12 actions in Editor Actions and makes them discoverable in Find Action", () => {
    for (const [id, , title] of ACTIONS) {
      expect(getAction(id)).toMatchObject({ title, category: "Editor Actions" });
      expect(getAction(id)?.hidden).not.toBe(true);
    }
    const search = (query: string) =>
      matchActions(allActions(), query, { isEnabled: () => true, recent: [] }).map((item) => item.id);
    expect(search("Up")).toContain("editor.up");
    expect(search("Down")).toContain("editor.down");
    expect(search("Left")).toContain("editor.left");
    expect(search("Right")).toContain("editor.right");
    expect(search("Line Start")).toContain("editor.lineStart");
    expect(search("Line End")).toContain("editor.lineEnd");
    expect(search("Up with Selection")).toContain("editor.upWithSelection");
    expect(search("Down with Selection")).toContain("editor.downWithSelection");
    expect(search("Left with Selection")).toContain("editor.leftWithSelection");
    expect(search("Right with Selection")).toContain("editor.rightWithSelection");
    expect(search("Line Start with Selection")).toContain("editor.lineStartWithSelection");
    expect(search("Line End with Selection")).toContain("editor.lineEndWithSelection");
  });

  it("registers the text start / end actions in Editor Actions with IDEA ids and default shortcuts", () => {
    for (const [id, ideaId, title] of TEXT_ACTIONS) {
      expect(getAction(id)).toMatchObject({ title, category: "Editor Actions" });
      expect(getAction(id)?.hidden).not.toBe(true);
      expect(IDEA_ACTIONS[ideaId]).toBe(id);
      expect(resolveActionId(ideaId)).toBe(id);
    }
    for (const preset of [intellijMacos, intellijWindows]) {
      for (const [id] of TEXT_ACTIONS) expect(preset[id]).toEqual([]);
    }
  });

  it("maps IDEA action ids for IdeaVim and imported keymaps with only intentional preset shortcuts", () => {
    for (const [id, ideaId] of ACTIONS) {
      expect(IDEA_ACTIONS[ideaId]).toBe(id);
      expect(resolveActionId(ideaId)).toBe(id);
      for (const [preset, keymap] of Object.entries(PRESETS)) {
        expect(keymap[id] ?? []).toEqual(VISUAL_STUDIO_CARET_BINDINGS[preset]?.[id] ?? []);
      }
    }

    const xml = `<keymap version="1" name="HomeRow" parent="VSCode (macOS)">
      <action id="EditorUp"><keyboard-shortcut first-keystroke="meta k"/></action>
      <action id="EditorDown"><keyboard-shortcut first-keystroke="meta j"/></action>
      <action id="EditorLeft"><keyboard-shortcut first-keystroke="control h"/></action>
      <action id="EditorRight"><keyboard-shortcut first-keystroke="control l"/></action>
      <action id="EditorLineStart"><keyboard-shortcut first-keystroke="meta h"/></action>
      <action id="EditorLineEnd"><keyboard-shortcut first-keystroke="meta l"/></action>
      <action id="EditorUpWithSelection"><keyboard-shortcut first-keystroke="shift meta k"/></action>
      <action id="EditorDownWithSelection"><keyboard-shortcut first-keystroke="shift meta j"/></action>
      <action id="EditorLeftWithSelection"><keyboard-shortcut first-keystroke="shift control h"/></action>
      <action id="EditorRightWithSelection"><keyboard-shortcut first-keystroke="shift control l"/></action>
      <action id="EditorLineStartWithSelection"><keyboard-shortcut first-keystroke="shift meta h"/></action>
      <action id="EditorLineEndWithSelection"><keyboard-shortcut first-keystroke="shift meta l"/></action>
    </keymap>`;
    const parsed = parseIdeaKeymap(xml);
    expect(parsed.unknownActions).toEqual([]);
    expect(parsed.overrides["editor.up"]).toEqual([normalizeBinding("Meta+K")]);
    expect(parsed.overrides["editor.lineStartWithSelection"]).toEqual([normalizeBinding("Meta+Shift+H")]);
    expect(parsed.overrides["editor.lineEndWithSelection"]).toEqual([normalizeBinding("Meta+Shift+L")]);
  });

  it("moves the caret on the focused diff pane (editable and read-only sides)", async () => {
    const editable = makeView("one\ntwo", 5); // "t|wo"
    const readonly = makeView("old\nnew", 5, 5, true);
    useContextKeys.setState({ diffEditorFocus: true }, true);

    editable.focus();
    await executeAction("editor.up");
    expect(editable.state.selection.main).toMatchObject({ anchor: 1, head: 1 });

    readonly.focus();
    await executeAction("editor.lineEnd");
    expect(readonly.state.selection.main).toMatchObject({ anchor: 7, head: 7 });
  });

  it.each([
    ["en", "Move Caret Up", "Move Caret to Line Start with Selection"],
    ["zh", "将光标向上移动", "将光标移至行首并选择"],
    ["zh-TW", "將游標向上移動", "將游標移至行首並選擇"],
  ])("has searchable %s titles", async (locale, upTitle, lineStartSelTitle) => {
    await setLocale(locale);
    expect(getAction("editor.up")?.title).toBe(upTitle);
    expect(getAction("editor.lineStartWithSelection")?.title).toBe(lineStartSelTitle);
  });
});
