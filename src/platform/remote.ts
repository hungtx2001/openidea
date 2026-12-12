/**
 * Local-only window state. Remote development (SSH, WSL, dev containers) is not part of
 * the product: every window works on a local project, so the helpers here answer for a
 * local path and never enable remote routing.
 */
import { create } from "zustand";
import { usePlatform } from "./platformInfo";
import { basename } from "./project";

export const useRemote = create<{
  session: null;
  lost: null;
  takenOver: false;
  reconnecting: false;
}>(() => ({ session: null, lost: null, takenOver: false, reconnecting: false }));

/** Whether this window's project lives on another machine (never). */
export function isRemoteWindow(): boolean {
  return false;
}

/** Whether `path` is the project folder of this window's remote session (never). */
export function isRemoteRoot(_path: string): boolean {
  return false;
}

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

/** A remote project location (`ssh://…`): none, since projects are local. */
export function parseRemoteLocation(_location: string): null {
  return null;
}
