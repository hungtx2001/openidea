import type { RunConfig } from "@/platform/ipc";
import { rerunSession, sessionsOf, stopSession, type RunSession, isLive } from "./store";

/** Selection, never tool-window focus or an unrelated process, determines the primary target. */
export function selectedTarget(selectedId: string | null, runs: RunSession[]) {
  const candidates = runs
    .filter((s) => isLive(s) && s.config.id === selectedId)
    .map((s) => ({
      name: s.config.name,
      startedAt: s.startedAt,
      paused: false,
      status: s.status,
      rerun: () => rerunSession(s.id),
      stop: () => void stopSession(s.id),
      resume: () => {},
    }));
  return candidates.sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
}

export function compoundTargets(config: RunConfig | undefined, runs: RunSession[]) {
  if (config?.kind !== "compound") return [];
  return sessionsOf(config, runs).map((s) => ({ status: s.status, stop: () => void stopSession(s.id) }));
}
