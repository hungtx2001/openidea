// pnpm vitest bench --run --reporter=verbose src/features/viewers/markdown/render.bench.ts
import { test } from "vitest";
import { LARGE_MARKDOWN } from "@/test/largeMarkdown";
import { createMarkdownRenderer, renderMarkdown } from "./render";

// A large document with an unclosed `<title>` in text: the preview keeps the whole-document
// pass until it is in backticks.
const asWritten = `${LARGE_MARKDOWN}\n\n${LARGE_MARKDOWN}`;
const doc = asWritten.replaceAll('"<title> failed', '"`<title>` failed');

/** `text` after one more keystroke in a paragraph in the middle. */
const typing = (text: string) => {
  const at = text.indexOf("\n\n", text.length >> 1);
  let typed = 0;
  return () => `${text.slice(0, at)} x${typed++ % 1000}${text.slice(at)}`;
};

test("Markdown preview: a keystroke in a large document", async ({ bench }) => {
  const edited = typing(doc);
  const render = createMarkdownRenderer();
  render(doc);
  await bench.compare(
    bench("whole document", () => {
      renderMarkdown(edited());
    }),
    bench("changed blocks", () => {
      render(edited());
    }),
  );
});

test("Markdown preview: opening a large document", async ({ bench }) => {
  await bench.compare(
    bench("whole document", () => {
      renderMarkdown(doc);
    }),
    bench("changed blocks", () => {
      createMarkdownRenderer()(doc);
    }),
  );
});

test("Markdown preview: a keystroke in a document with an unclosed tag", async ({ bench }) => {
  const edited = typing(asWritten);
  const render = createMarkdownRenderer();
  render(asWritten);
  await bench.compare(
    bench("whole document", () => {
      renderMarkdown(edited());
    }),
    bench("changed blocks", () => {
      render(edited());
    }),
  );
});
