import { useId } from "react";
import type { MarkdownPreviewLayout, MarkdownSoftLineBreaks } from "@/bindings";
import { NumberInput, Row, Section, Select, SettingToggle } from "../components/Form";
import { useSetting } from "../components/context";

/** Languages & Frameworks › Markdown, after IDEA's: application-level, preview font size follows the editor font until set. */
export function MarkdownPage() {
  const id = useId();
  const [layout, setLayout] = useSetting<MarkdownPreviewLayout>("languages.markdown.previewLayout");
  const [size, setSize] = useSetting<number | null>("languages.markdown.previewFontSize");
  const [softLineBreaks, setSoftLineBreaks] = useSetting<MarkdownSoftLineBreaks>("languages.markdown.softLineBreaks");
  const [editorSize] = useSetting<number>("editor.fontSize");
  const [runCommands] = useSetting<boolean>("languages.markdown.runCommands");
  const [directory, setDirectory] = useSetting<"project" | "file" | null>("languages.markdown.commandDirectory");
  return (
    <>
      <Section title="Preview">
        <Row label="Preview layout">
          <Select value={layout} options={PREVIEW_LAYOUTS} onChange={setLayout} aria-label="Preview layout" />
        </Row>
        <Row
          label="Preview font size"
          htmlFor={id}
          hint="Also used by Markdown cells in Jupyter notebooks. Defaults to the editor font size, independent of the UI font size."
        >
          <NumberInput
            id={id}
            value={size ?? editorSize}
            onChange={setSize}
            min={8}
            max={72}
            integer
            unit="px"
            aria-label="Preview font size"
          />
        </Row>
        <Row
          label="Soft line breaks"
          hint="Choose whether a single newline inside a paragraph collapses into a space or renders as a line break."
        >
          <Select
            value={softLineBreaks}
            options={SOFT_LINE_BREAK_OPTIONS}
            onChange={setSoftLineBreaks}
            aria-label="Soft line breaks"
          />
        </Row>
      </Section>
      <Section title="Commands">
        <SettingToggle
          k="languages.markdown.runCommands"
          label="Detect commands that can be run right from Markdown files"
        />
        <Row label="Run commands from" disabled={!runCommands}>
          <Select<"project" | "file">
            value={directory ?? ("" as "project")}
            options={DIRECTORY_OPTIONS}
            onChange={setDirectory}
            disabled={!runCommands}
            aria-label="Run commands from"
          />
        </Row>
      </Section>
    </>
  );
}

const PREVIEW_LAYOUTS = [
  { value: "sideBySide", label: "Side by side" },
  { value: "stacked", label: "Stacked" },
] as const;

const SOFT_LINE_BREAK_OPTIONS = [
  { value: "standard", label: "Standard Markdown" },
  { value: "break", label: "Break on single newline" },
] as const;

const DIRECTORY_OPTIONS = [
  { value: "project", label: "Project directory" },
  { value: "file", label: "Markdown file parent directory" },
] as const;
