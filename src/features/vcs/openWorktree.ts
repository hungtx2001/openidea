import { executeAction } from "@/platform/actions";

/** Opens a worktree as a project. */
export async function openWorktree(path: string, newWindow = false): Promise<void> {
  await executeAction("file.openProjectPath", newWindow ? { path, newWindow } : path);
}
