import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { executeAction } from "@/platform/actions";
import { getContext, setContext, useContextKeys } from "@/platform/context";
import { registerLspActions } from "./actions";
import { registerInlineCompletionActions } from "./inlineCompletion";
import { editorController, useEditorStatus, useTabs } from "@/editor/core/controller";
import { initialTabsState } from "@/editor/core/model/tabs";

const { formatDocument, showIntentions, refactorThis, requestInline, showHint } = vi.hoisted(() => ({
  formatDocument: vi.fn(),
  showIntentions: vi.fn(),
  refactorThis: vi.fn(),
  requestInline: vi.fn(),
  showHint: vi.fn(),
}));
vi.mock("./format", async (original) => ({
  ...(await original<typeof import("./format")>()),
  formatDocument,
}));
vi.mock("./intentions", async (original) => ({
  ...(await original<typeof import("./intentions")>()),
  showIntentions,
}));
vi.mock("@/editor/refactor", async (original) => ({
  ...(await original<typeof import("@/editor/refactor")>()),
  refactorThis,
}));
vi.mock("./inlineCompletion", async (original) => ({
  ...(await original<typeof import("./inlineCompletion")>()),
  requestInline,
}));
vi.mock("./hint", async (original) => ({
  ...(await original<typeof import("./hint")>()),
  showHint,
}));

const ctrl = editorController();
let dispose: () => void;
beforeAll(() => {
  const lsp = registerLspActions();
  const inline = registerInlineCompletionActions();
  dispose = () => {
    inline();
    lsp();
  };
  ctrl.start();
});
afterAll(() => {
  ctrl.stop();
  dispose();
});
afterEach(() => {
  useTabs.setState(initialTabsState(), true);
  useEditorStatus.setState({ status: null });
  useContextKeys.setState({}, true);
  vi.clearAllMocks();
});

/** Mounts the text editor of an open tab. */
async function mountTextEditor(path = "/p/a.ts"): Promise<EditorView> {
  await ctrl.openFile(path, { focus: false });
  const slot = ctrl.activeSlot!;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = slot.mount(host);
  ctrl.onMounted(slot);
  return view;
}

describe("editor actions in the focused text editor", () => {
  it("run in the focused text editor", async () => {
    const view = await mountTextEditor();
    setContext("projectOpen", true);
    view.focus();
    await vi.waitFor(() => expect(getContext().editorTextFocus).toBe(true));
    await executeAction("code.reformat");
    expect(formatDocument).toHaveBeenCalledWith(view, { explicit: true });
    expect(formatDocument).toHaveBeenCalledOnce();
  });
});
