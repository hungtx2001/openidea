/** The editor-based text field: the field stays controlled and Esc leaves it. */
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import { TextField, type TextFieldHandle } from "./TextField";

const contentOf = (label: string) => {
  const el = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!el) throw new Error("field not rendered");
  return el;
};

const viewOf = (label: string): EditorView => {
  const view = EditorView.findFromDOM(contentOf(label));
  if (!view) throw new Error("not an editor field");
  return view;
};

/** Parent stores the text, like the commit message store does. */
function renderControlled(label: string, initial: string) {
  const onChange = vi.fn();
  function Holder() {
    const [text, setText] = useState(initial);
    return (
      <TextField
        path="test://field"
        ariaLabel={label}
        value={text}
        onChange={(t) => {
          onChange(t);
          setText(t);
        }}
      />
    );
  }
  render(<Holder />);
  return { onChange };
}

/** Parent owns the value outright: rerender replaces it from the outside. */
function renderStatic(label: string, initial: string) {
  const onChange = vi.fn();
  function Holder({ text }: { text: string }) {
    return <TextField path="test://field" ariaLabel={label} value={text} onChange={onChange} />;
  }
  const { rerender } = render(<Holder text={initial} />);
  return { rerender: (next: string) => rerender(<Holder text={next} />) };
}

/** A controlled field exposing the handle, for focus and view assertions. */
function renderHandleField(label: string, initial: string) {
  function Holder() {
    const [text, setText] = useState(initial);
    const ref = useRef<TextFieldHandle>(null);
    return (
      <>
        <TextField path="test://field" ariaLabel={label} value={text} onChange={setText} ref={ref} />
        <button onClick={() => ref.current?.focus()}>focus field</button>
      </>
    );
  }
  render(<Holder />);
}

describe("TextField", () => {
  it("is a focusable editor textbox that reports typed text", () => {
    const { onChange } = renderControlled("Field", "");
    const view = viewOf("Field");
    expect(contentOf("Field").getAttribute("role")).toBe("textbox");
    act(() => {
      view.focus();
      view.dispatch(view.state.replaceSelection("typed"), { userEvent: "input.type" });
    });
    expect(view.state.doc.toString()).toBe("typed");
    expect(onChange).toHaveBeenLastCalledWith("typed");
  });

  it("paints its caret in the theme's caret colour, not CodeMirror's black (#7433)", () => {
    renderControlled("Field", "");
    expect(getComputedStyle(contentOf("Field")).caretColor).toBe("var(--caret, var(--fg-strong))");
  });

  it("follows an external value change", () => {
    const { rerender } = renderStatic("Field", "first");
    const view = viewOf("Field");
    expect(view.state.doc.toString()).toBe("first");
    rerender("second");
    expect(view.state.doc.toString()).toBe("second");
  });

  it("keeps the focus in the field and Esc leaves it", () => {
    renderHandleField("Field", "text");
    const view = viewOf("Field");
    act(() => view.focus());
    expect(document.activeElement).toBe(view.contentDOM);
    fireEvent.keyDown(view.contentDOM, { key: "Escape" });
    expect(document.activeElement).not.toBe(view.contentDOM);
  });

  it("takes no edits while read-only, and reports caret moves that don't change the text", () => {
    const onSelectionChange = vi.fn();
    function Holder({ readOnly }: { readOnly: boolean }) {
      const [text, setText] = useState("hello");
      return (
        <TextField
          path="test://field"
          ariaLabel="Field"
          value={text}
          onChange={setText}
          readOnly={readOnly}
          onSelectionChange={onSelectionChange}
        />
      );
    }
    const { rerender } = render(<Holder readOnly={false} />);
    const view = viewOf("Field");
    act(() => view.dispatch({ selection: { anchor: 2 } }));
    expect(onSelectionChange).toHaveBeenCalledWith(2, view);
    rerender(<Holder readOnly />);
    expect(view.state.readOnly).toBe(true);
    expect(contentOf("Field").getAttribute("contenteditable")).toBe("false");
    rerender(<Holder readOnly={false} />);
    expect(view.state.readOnly).toBe(false);
  });

  it("handles undo and redo from historyBeforeInput events", () => {
    renderControlled("Field", "start");
    const view = viewOf("Field");
    act(() => {
      view.focus();
      view.dispatch({ changes: { from: 5, insert: " edited" }, userEvent: "input.type" });
    });
    expect(view.state.doc.toString()).toBe("start edited");
    act(() => {
      view.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", cancelable: true }));
    });
    expect(view.state.doc.toString()).toBe("start");
    act(() => {
      view.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyRedo", cancelable: true }));
    });
    expect(view.state.doc.toString()).toBe("start edited");
  });
});
