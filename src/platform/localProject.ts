/**
 * Project location helpers for a local window. The project a window shows always lives on
 * this machine, so these are the local answers `platform/remote` used to give.
 */
import { usePlatform } from "./platformInfo";
import { basename } from "./project";

/** The OS this window's commands run on. */
export function hostOs(): string {
  return usePlatform.getState().os;
}

/** Project name for a local path. */
export function openingDisplayName(path: string): string {
  const raw = path.replace(/\/+$/, "");
  return basename(raw) || raw || path;
}

/** Human-readable path for a local folder. */
export function openingDisplayPath(path: string): string {
  return path;
}

/** The location of this window's project: its local root. */
export function projectLocation(root: string | null | undefined): string | null {
  return root ?? null;
}
