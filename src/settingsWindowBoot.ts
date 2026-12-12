import type { ComponentType } from "react";
import { installLocaleSync } from "./features/app/locale";
import { activate as projectTrust } from "./features/project-trust";
import { activateSettingsWindow } from "./features/settings/settingsWindow";
import { SettingsWindow } from "./features/settings/window/SettingsWindow";
import { activateSettingsPages as vcsPages } from "./features/vcs/settingsPages";
import { activateList } from "./windowBoot";
import { provideEmbeddedTerminal } from "./workbench/contributions";

/** The embedded terminal, loaded on first use. */
function embeddedTerminal(): () => void {
  provideEmbeddedTerminal(async (host, options) =>
    (await import("./features/terminal/loader"))
      .loadTerminalRuntime()
      .then((rt) => rt.createEmbeddedTerminal(host, options)),
  );
  return () => provideEmbeddedTerminal(undefined);
}

/**
 * Native Settings window of project window `parent`: only the settings pages
 * (no workbench, project services, CodeMirror editors or tool windows).
 */
export function bootSettingsWindow(parent: string): ComponentType {
  activateList("settings pages", [
    ["project-trust", projectTrust],
    ["locale", installLocaleSync],
    ["settings", () => activateSettingsWindow(parent)],
    ["terminal", embeddedTerminal],
    ["vcs", vcsPages],
  ]);
  return SettingsWindow;
}
