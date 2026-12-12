/** A large Markdown document for preview renderers: enough blocks that a keystroke reuses most. */
const section = (i: number) =>
  [
    `## Section ${i}`,
    `Paragraph ${i} with [a link](https://example.test/${i}), \`code\`, and **strong text**.`,
    `- item one\n- item two\n- item three`,
    `| a | b |\n| --- | --- |\n| ${i} | ${i + 1} |`,
  ].join("\n\n");

export const LARGE_MARKDOWN = `# Large document\n\nThe literal "<title> failed: reason" appears here.\n\n${Array.from(
  { length: 400 },
  (_, i) => section(i),
).join("\n\n")}\n`;
