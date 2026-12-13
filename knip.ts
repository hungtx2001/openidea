import type { KnipConfig } from "knip";

const config: KnipConfig = {
  // Entries come from the Vite (index.html), Vitest, Playwright and package.json script plugins;
  // standalone browser fixtures are loaded by their own HTML pages.
  entry: ["e2e/*.fixture.{ts,tsx}", "perf/**/*.fixture.{ts,tsx}"],
  project: [
    // `mdx` covers the compiled-extension hint: MDX is a dependency of the docs, not of `src`.
    "src/**/*.{ts,tsx,css,mdx}",
    "!src/editor/core/cm/angular/parser.terms.ts",
    "!src/editor/core/cm/jsp/parser.terms.ts",
    "!src/editor/core/cm/astro/parser.terms.ts",
    "!src/editor/core/cm/django/parser.terms.ts",
    "!src/editor/core/cm/freemarker/parser.terms.ts",
    "scripts/**/*.ts",
    "perf/**/*.ts",
    "evals/**/*.ts",
    "e2e/**/*.ts",
    "smoke/**/*.ts",
  ],
  ignoreExportsUsedInFile: true,
  // System tools used by formatting and language smoke fixtures.
  ignoreBinaries: ["rustfmt", "rustup", "composer", "svn", "svnadmin"],
  // Referenced from src/styles/fonts.css by @font-face url(), which the CSS compiler below
  // does not see.
  ignoreDependencies: ["@fontsource-variable/inter", "@fontsource-variable/jetbrains-mono"],
  compilers: {
    // Fonts come in through `@import` in global.css; CSS Modules share classes with
    // `composes: name from "file"`, which knip does not follow on its own.
    css: (text: string) =>
      [
        ...[...text.matchAll(/(?<=@)import[^;]+/g)].map((m) => m[0]),
        ...[...text.matchAll(/composes:[^;]*?from\s+"([^"]+)"/g)].map((m) => `import "${m[1]}"`),
      ].join("\n"),
  },
};

export default config;
