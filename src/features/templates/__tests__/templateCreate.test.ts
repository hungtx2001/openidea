import { afterEach, describe, expect, it, vi } from "vitest";
import { createFromTemplate } from "../files/create";
import { renderFileTemplate, type FileTemplate } from "../files/model";
import { useProject } from "@/platform/project";

const files = vi.hoisted(() => new Map<string, string>());
const calls = vi.hoisted(() => ({
  bytes: vi.fn(),
  empty: vi.fn(),
  openFile: vi.fn(),
  notify: vi.fn(),
  resolve: vi.fn(),
  rollback: vi.fn(),
}));

const view = vi.hoisted(() => ({
  state: { doc: { length: 0, toString: () => "" }, selection: { main: { head: 0 } } },
  dispatch: vi.fn(),
  focus: vi.fn(),
}));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: (result: unknown) => result,
  commands: {
    fsCreateFileBytes: (path: string, data: string) => {
      calls.bytes(path);
      files.set(path, new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0))));
      return Promise.resolve(null);
    },
    fsCreateFile: (path: string) => {
      calls.empty(path);
      files.set(path, "");
      return Promise.resolve(null);
    },
    fsReadDir: () => Promise.resolve([]),
  },
}));

vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  editorsFor: (path: string) => (/\.py$/.test(path) ? [{ view }] : []),
  activeEditor: () => null,
}));

vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: vi.fn(async () => true),
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({
    openFile: async (path: string) => void calls.openFile(path),
    saveAll: async () => {},
  }),
  maybeEditorService: () => ({ activePath: () => null }),
  notifications: () => ({ notify: calls.notify }),
  resolveFileEditor: (path: string) => {
    calls.resolve(path);
    // A provided editor: its own editor kind, no CodeMirror view.
    return Promise.resolve(
      /\.custom$/.test(path)
        ? { input: { kind: "custom-doc", key: `custom:${path}` }, admit: () => {}, rollback: calls.rollback }
        : null,
    );
  },
}));

const BODY = "Title: $NAME$\n";

const custom: FileTemplate = {
  id: "user.custom",
  name: "Custom Document",
  icon: "file",
  extension: "custom",
  nameStyle: "asis",
  kinds: [{ id: "document", label: "Document", body: BODY }],
};

afterEach(() => {
  files.clear();
  vi.clearAllMocks();
  useProject.setState({ project: null });
});

describe("createFromTemplate", () => {
  it("writes the rendered body before a provided editor takes the file", async () => {
    useProject.setState({ project: { root: "/p", name: "p" } as never });
    const path = await createFromTemplate(custom, custom.kinds[0]!, "/p", "analysis");

    expect(path).toBe("/p/analysis.custom");
    expect(files.get(path)).toBe(BODY.replace("$NAME$", "analysis"));
    expect(calls.empty).not.toHaveBeenCalled();
    // The kind owns the document, so there is no "could not insert" warning.
    expect(calls.notify).not.toHaveBeenCalled();
    expect(calls.resolve).toHaveBeenCalledWith(path);
    // The probe's acquisitions are released.
    expect(calls.rollback).toHaveBeenCalledTimes(1);
    expect(calls.openFile).toHaveBeenCalledWith(path);
    // The body is on disk before the editor reads it.
    expect(calls.bytes.mock.invocationCallOrder[0]!).toBeLessThan(calls.openFile.mock.invocationCallOrder[0]!);
  });

  it("inserts a text template into the editor view, caret at $END$", async () => {
    const py: FileTemplate = {
      ...custom,
      id: "user.py",
      extension: "py",
      kinds: [{ id: "script", label: "Script", body: "print(1)\n$END$" }],
    };
    const path = await createFromTemplate(py, py.kinds[0]!, "/p", "main");

    expect(calls.bytes).not.toHaveBeenCalled();
    expect(calls.empty).toHaveBeenCalledWith(path);
    expect(view.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { from: 0, insert: "print(1)\n" }, userEvent: "input" }),
    );
    expect(calls.notify).not.toHaveBeenCalled();
  });

  it("creates an empty file when the template renders nothing", async () => {
    const empty: FileTemplate = { ...custom, kinds: [{ id: "blank", label: "Empty", body: "" }] };
    const path = await createFromTemplate(empty, empty.kinds[0]!, "/p", "blank");

    expect(calls.empty).toHaveBeenCalledWith(path);
    expect(files.get(path)).toBe("");
    expect(calls.bytes).not.toHaveBeenCalled();
    expect(calls.notify).not.toHaveBeenCalled();
  });

  it("renders a body a text template would have got", () => {
    const { text } = renderFileTemplate(BODY, { name: "report", fileName: "report.custom" });
    expect(text).toBe("Title: report\n");
  });
});
