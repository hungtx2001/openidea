/** Remote process rows for the resource dashboard. */
import type { MemoryCategory, ProcessMemory } from "@/platform/ipc";
import { formatPercent, formatSize } from "./format";

const byCategory = (rows: ProcessMemory[], c: MemoryCategory) => rows.filter((r) => r.category === c);

function sum(rows: ProcessMemory[]): number | null {
  const known = rows.filter((r) => r.bytes != null);
  return known.length ? known.reduce((n, r) => n + r.bytes!, 0) : null;
}

export interface BreakdownRow {
  key: string;
  label: string;
  /** Project, windows, run kind… */
  detail: string | null;
  value: string;
  cpu: string;
  pid: number;
  processes: number;
  /** A language server, run, terminal or other child the user may end (never OpenIDEA's own processes). */
  endable: boolean;
}

export interface BreakdownSection {
  title: string;
  total: string;
  cpu: string;
  rows: BreakdownRow[];
}

function cpuSum(rows: ProcessMemory[]): number | null {
  const known = rows.filter((r) => r.cpuPercent != null);
  return known.length ? known.reduce((n, r) => n + r.cpuPercent!, 0) : null;
}

const SECTIONS: Array<{ category: MemoryCategory; title: string }> = [
  { category: "app", title: "OpenIDEA" },
  { category: "languageServer", title: "Language servers" },
  { category: "process", title: "Processes" },
];

/** Popup sections, one per non-empty category, rows in backend order. */
export function memorySections(rows: ProcessMemory[]): BreakdownSection[] {
  return SECTIONS.flatMap(({ category, title }) => {
    const items = byCategory(rows, category);
    if (!items.length) return [];
    return [
      {
        title,
        total: formatSize(sum(items)),
        cpu: formatPercent(cpuSum(items)),
        rows: items.map((r, i) => ({
          key: `${category}:${i}:${r.label}`,
          label: r.label,
          detail: r.detail,
          value: formatSize(r.bytes),
          cpu: formatPercent(r.cpuPercent),
          pid: r.pid,
          processes: r.processes,
          endable: category !== "app",
        })),
      },
    ];
  });
}
