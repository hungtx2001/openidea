import type { ComponentType } from "react";
import { installLocaleSync } from "./features/app/locale";
import { trackRuntimeSettings } from "./features/settings/runtime";
import { activateCloneLaunches, CloneWindow } from "./features/vcs/cloneWindow";
import { VcsDialogHost } from "./features/vcs/dialogs";
import { registerOverlay } from "./workbench/contributions";
import { activateDialogWindow } from "./workbench/dialogWindow";
import { activateList } from "./windowBoot";

/** Get from VCS window of project window `parent`: the clone dialog, no workbench. */
export function bootCloneWindow(parent: string): ComponentType {
  activateList("clone window", [
    ["locale", installLocaleSync],
    ["settings", trackRuntimeSettings],
    ["dialog", () => activateDialogWindow(parent)],
    // Subversion's repository locations and SVN Checkout Options open dialogs of their own.
    ["vcs dialogs", () => registerOverlay({ id: "vcs.dialogs", component: VcsDialogHost })],
    ["launch", activateCloneLaunches],
  ]);
  return CloneWindow;
}
