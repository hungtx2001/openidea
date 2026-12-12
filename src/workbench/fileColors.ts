/** File Colors for the views that show them (project view, editor tabs, navigation lists). */
import { useMemo } from "react";
import { fileColorOf, fileColorSettings, type FileColorPlace } from "@/platform/fileColors";
import { useProject } from "@/platform/project";
import { useScopeContext } from "@/platform/scopes";

const rawFileColors = (s: { settings: unknown }) => (s.settings as { fileColors?: unknown } | null)?.fileColors;

/**
 * The colour lookup of `place`, or null while file colours are off there. Navigation lists
 * (Choose Implementation, Go to targets) show them whenever File Colors are on, as IDEA does. It changes
 * with the settings and the project's roots; lookups are memoised per path.
 */
export function useFileColors(
  place: FileColorPlace | "navigation",
): ((path: string, dir?: boolean) => string | undefined) | null {
  const raw = useProject(rawFileColors);
  const ctx = useScopeContext();
  return useMemo(() => {
    const s = fileColorSettings(raw);
    if (!s.enabled || (place !== "navigation" && !s[place]) || !s.colors.length) return null;
    const memo = new Map<string, string | undefined>();
    return (path, dir = false) => {
      const key = dir ? `${path}/` : path;
      if (!memo.has(key)) memo.set(key, fileColorOf(path, s, ctx, dir));
      return memo.get(key);
    };
  }, [raw, ctx, place]);
}
