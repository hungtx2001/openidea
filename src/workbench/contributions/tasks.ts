/** The operation the host is currently showing. */
export interface ProgressSnapshot {
  title: string;
  message: string | null;
  /** 0..1, or null when indeterminate. */
  fraction: number | null;
  done: boolean;
}

export function progressFraction(fraction: number | null | undefined, done = false): number | null {
  return done ? 1 : fraction != null && Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : null;
}
