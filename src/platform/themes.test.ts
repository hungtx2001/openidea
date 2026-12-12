import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_THEMES, isBuiltinTheme, themeChoices, themeKind } from "./themes";
import { _setSchemeSource, effectiveScheme, schemeCss, schemeTokens, themeScheme } from "./colorScheme";
import {
  applyThemeAttributes,
  resolveTheme,
  resolveThemeId,
  schemeSelectOptions,
  themeSelectOptions,
} from "@/workbench/theme";
import { colorSchemeItems, themeItems } from "@/workbench/quickSwitch";
import { validateSettings } from "@/features/settings/model/schema";

const css = readFileSync("src/styles/tokens.css", "utf8");
_setSchemeSource(css);
afterEach(() => {
  delete document.documentElement.dataset.colorTheme;
  delete document.documentElement.dataset.contrast;
});

describe("built-in palettes", () => {
  it.each(BUILTIN_THEMES)("preserves $id through validation and system resolution", ({ id, kind }) => {
    const a = { theme: id, preferredLightTheme: id, preferredDarkTheme: id };
    expect(validateSettings({ appearance: a }).appearance).toMatchObject(a);
    expect(resolveThemeId(a, false)).toBe(id);
    expect(resolveTheme(id, false)).toBe(kind);
    expect(resolveThemeId({ ...a, syncWithOs: true }, true)).toBe(id);
    expect(resolveThemeId({ ...a, theme: "system" }, false)).toBe(id);
    applyThemeAttributes(id);
    expect(document.documentElement.dataset.theme).toBe(kind);
    expect(themeScheme()).toBe(id);
    expect(effectiveScheme(id)).toBe(id);
    expect(schemeCss("theme-default", undefined)).toBe("");
    expect(schemeTokens(id).get("--bg-editor")).not.toContain("var(");
  });

  it("rejects unknown ids and retains legacy fallbacks", () => {
    expect(isBuiltinTheme("not-a-theme")).toBe(false);
    expect(resolveThemeId({ theme: "bad" }, true)).toBe("light");
    expect(resolveThemeId({ theme: "system", preferredDarkTheme: "bad" }, false)).toBe("dark");
    expect(themeKind("solarized-light")).toBe("light");
  });

  // Token coverage of every palette theme: settings/__tests__/contrast.test.ts.
  it("resolves editor scheme tokens from the palettes", () => {
    expect(schemeTokens("solarized-light").get("--bg-editor")).toBe("#fdf6e3");
    expect(schemeTokens("solarized-dark").get("--bg-editor")).toBe("#002b36");
    expect(schemeTokens("solarized-dark").get("--syn-string")).toBe("#2aa198");
    expect(schemeTokens("solarized-light").get("--ansi-bright-blue")).toBe("#839496");
    expect(schemeTokens("dracula").get("--bg-editor")).toBe("#282a36");
    expect(schemeTokens("dracula").get("--syn-function")).toBe("#50fa7b");
    expect(schemeTokens("dracula").get("--syn-function-call")).toBe("#50fa7b");
  });

  it("keeps explicit editor schemes and per-scheme edits independent of UI palettes", () => {
    applyThemeAttributes("solarized-light");
    expect(schemeCss("solarized-dark", undefined)).toContain("--bg-editor: #002b36 !important");
    expect(schemeCss("theme-default", { "solarized-light": { keyword: { foreground: "#123456" } } })).toContain(
      "--syn-keyword: #123456 !important",
    );
    applyThemeAttributes("solarized-dark");
    expect(schemeCss("theme-default", { "solarized-light": { keyword: { foreground: "#123456" } } })).toBe("");
  });

  it("sets palette, contrast and high-contrast attributes from the theme id", () => {
    const root = document.documentElement;
    applyThemeAttributes("solarized-dark", root);
    expect(root.dataset.colorTheme).toBe("solarized-dark");
    applyThemeAttributes("dark-hc", root);
    expect(root.dataset.colorTheme).toBeUndefined();
    expect(root.dataset.contrast).toBe("high");
    applyThemeAttributes("solarized-dark", root);
    expect(root.dataset.contrast).toBeUndefined();
  });
});

describe("theme pickers", () => {
  it("offer the built-in themes in settings order", () => {
    expect(themeChoices.map((t) => t.label)).toEqual(BUILTIN_THEMES.map((t) => t.label));
    expect(themeSelectOptions(themeChoices)).toEqual(BUILTIN_THEMES.map((t) => ({ value: t.id, label: t.label })));
  });

  it("mark the current theme in the quick switch menu", () => {
    const items = themeItems("light");
    expect(items).toHaveLength(BUILTIN_THEMES.length);
    expect(items.find((i) => "checked" in i && i.checked)).toMatchObject({ label: "Islands Light" });
  });

  it("list the built-in colour schemes and their picker options", () => {
    const schemes = colorSchemeItems("solarized-dark");
    expect(schemes.find((item) => "checked" in item && item.checked)).toMatchObject({ label: "Solarized Dark" });
    expect(schemeSelectOptions({})).toEqual(
      expect.arrayContaining([{ value: "theme-default", label: "Theme default" }]),
    );
  });

  it("falls back unknown theme settings to a built-in", () => {
    expect(validateSettings({ appearance: { theme: "plugin:/x" } }).appearance.theme).toBe("light");
  });
});
