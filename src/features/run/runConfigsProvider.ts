/** Command provider for run configurations (npm scripts, cargo targets, user configurations…). */
import { executeAction } from "@/platform/actions";
import type { CommandProvider } from "@/workbench/contributions";
import { useRun } from "./store";

export const runConfigsProvider: CommandProvider = {
  id: "run.configs",
  order: 10,
  // A configuration's name is no shell command: the terminal leaves it to the shell, as IDEA does.
  accepts: (line, terminal) => !terminal && useRun.getState().configs.some((c) => c.name === line.trim()),
  execute(line, terminal) {
    const config = !terminal && useRun.getState().configs.find((c) => c.name === line.trim());
    if (!config) return false;
    void executeAction("run.runConfig", config.id);
    return true;
  },
};
