import type { RunConfig } from "@/platform/ipc";
import { stopSession, type RunSession, isLive } from "./store";

/** One execution of a service configuration. */
export interface ServiceSession {
  config: RunConfig;
  startedAt: number;
  run?: RunSession;
}

export function serviceSessions(runs: readonly RunSession[]): ServiceSession[] {
  return runs.map((run) => ({ config: run.config, startedAt: run.startedAt, run }));
}

export function liveServiceSession(session: ServiceSession): boolean {
  return !!(session.run && isLive(session.run));
}

function compareSessions(a: ServiceSession, b: ServiceSession): number {
  const key = (s: ServiceSession) => s.run?.id ?? "";
  return (
    Number(liveServiceSession(b)) - Number(liveServiceSession(a)) ||
    b.startedAt - a.startedAt ||
    key(a).localeCompare(key(b))
  );
}

export function currentServiceSessions(sessions: readonly ServiceSession[]): Map<string, ServiceSession> {
  const out = new Map<string, ServiceSession>();
  for (const session of sessions) {
    const previous = out.get(session.config.id);
    if (!previous || compareSessions(session, previous) < 0) out.set(session.config.id, session);
  }
  return out;
}

export function currentServiceSession(
  configId: string,
  sessions: readonly ServiceSession[],
): ServiceSession | undefined {
  return currentServiceSessions(sessions).get(configId);
}

export async function stopServiceSessions(sessions: readonly ServiceSession[]): Promise<void> {
  for (const s of sessions) {
    // oxlint-disable-next-line no-await-in-loop -- stops happen in display order so lifecycle transitions stay ordered
    if (s.run && liveServiceSession(s)) await stopSession(s.run.id);
  }
}
