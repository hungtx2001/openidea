/**
 * Run targets (Settings › Run Targets): configurations with a `target` run over
 * SSH, in a Docker / Compose container or in a WSL distribution. Labels and the
 * connection remedies of `runStart`.
 */
import { useRunTargets, withRunTarget } from "@/platform/runTargetSelection";
import { tx } from "@/platform/i18n";
import { call, commands, IpcError, type RunConfig } from "@/platform/ipc";
import { inContainer, type RunTargetValid, type SshConfigValid } from "@/platform/remoteSettings";
import { workflowSettings } from "@/platform/workflowSettings";
import { confirm } from "@/workbench/messages";
import { promptSecret } from "./dialogs";

/** The run target `config` runs on; undefined when it runs locally or the target is gone. */
export function targetOf(
  config: Pick<RunConfig, "target">,
  targets: readonly RunTargetValid[] = workflowSettings().runTargets,
): RunTargetValid | undefined {
  return config.target ? targets.find((t) => t.id === config.target) : undefined;
}

/** Display name of the target `config` runs on (its id when missing); null when local. */
export function targetName(
  config: Pick<RunConfig, "target">,
  targets: readonly RunTargetValid[] = workflowSettings().runTargets,
): string | null {
  if ("command" in config) config = withRunTarget(config as RunConfig);
  if (!config.target) return null;
  const t = targetOf(config, targets);
  return t ? t.name.trim() || t.id : config.target;
}

/** `name @ target` for configurations on a run target, else the name. */
export function remoteLabel(
  config: Pick<RunConfig, "name" | "target">,
  targets: readonly RunTargetValid[] = workflowSettings().runTargets,
): string {
  const t = targetName(config, targets);
  return t ? `${config.name} @ ${t}` : config.name;
}

/** `remoteLabel` that re-renders when the run targets change. */
export function useRemoteLabel(): (config: Pick<RunConfig, "name" | "target">) => string {
  const targets = useRunTargets();
  return (config) => remoteLabel(config, targets);
}

/** `config` running on `target` (empty: this machine, the key is dropped). */
export function withTarget(config: RunConfig, target: string): RunConfig {
  const { target: _previous, ...rest } = config;
  return target || workflowSettings().run.defaultTarget ? { ...rest, target } : rest;
}

/**
 * The id of the Docker / Compose / WSL run target `config` runs in: its own target, else, for a
 * Python configuration, the project interpreter's (`target:<id>`, as ide-sdk's `run_target` picks
 * it). The paths such a run prints are looked up through `runContainerPath`.
 */
export function containerTarget(
  config: RunConfig | null | undefined,
  targets: readonly RunTargetValid[] = workflowSettings().runTargets,
): string | null {
  if (!config) return null;
  const target = targetOf(withRunTarget(config), targets);
  return target && (inContainer(target) || target.kind === "wsl") ? target.id : null;
}

export type StartRemedy = "trustHost" | "sshSecret" | null;

/** What a failed remote `runStart` needs from the user. */
export function startRemedy(message: string): StartRemedy {
  if (/^Unknown SSH host key/.test(message)) return "trustHost";
  if (/^SSH (password|key passphrase) required|passphrase required|^cannot decrypt SSH key/.test(message))
    return "sshSecret";
  return null;
}

export interface RemedyDeps {
  confirmTrust: (message: string) => Promise<boolean>;
  askSecret: (message: string, save: boolean) => Promise<{ secret: string; save: boolean } | null>;
  trustHost: (sshConfig: string) => Promise<unknown>;
  setSecret: (sshConfig: string, secret: string, save: boolean) => Promise<unknown>;
  targets: () => readonly RunTargetValid[];
  sshConfigs: () => readonly SshConfigValid[];
}

const defaultDeps: RemedyDeps = {
  confirmTrust: (message) =>
    confirm({
      title: "Unknown SSH Host",
      icon: "warning",
      message: `${message}. ${tx("The authenticity of the host cannot be established. Trust it and add the key to ~/.ssh/known_hosts?")}`,
      ok: "Trust and Connect",
    }),
  askSecret: (message, save) => promptSecret(message, save),
  trustHost: (id) => call(commands.sshTrustHost(id)),
  setSecret: (id, secret, save) => commands.sshSetSecret(id, secret, save),
  targets: () => workflowSettings().runTargets,
  sshConfigs: () => workflowSettings().ssh.configs,
};

/**
 * Starts a configuration through `start`; when it runs on a target and the SSH
 * connection needs a host key trusted or a secret, asks for it and retries
 * (each remedy at most once). Other errors, and declined remedies, rethrow.
 */
export async function startWithRemedies<T>(
  config: Pick<RunConfig, "target">,
  start: () => Promise<T>,
  deps: RemedyDeps = defaultDeps,
): Promise<T> {
  const used = new Set<StartRemedy>();
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- retry loop: an attempt must finish before its failure can be classified and one remedy applied; `used` tracks tried remedies across iterations
      return await start();
    } catch (e) {
      if (!config.target || !(e instanceof IpcError)) throw e;
      const remedy = startRemedy(e.message);
      const sshConfig = targetOf(config, deps.targets())?.sshConfig;
      if (!remedy || used.has(remedy) || !sshConfig) throw e;
      used.add(remedy);
      if (remedy === "trustHost") {
        // oxlint-disable-next-line no-await-in-loop -- do not trust the host until the user confirms; a declined prompt rethrows the original start error
        if (!(await deps.confirmTrust(e.message))) throw e;
        // oxlint-disable-next-line no-await-in-loop -- the host must be trusted before the next `start` attempt
        await deps.trustHost(sshConfig);
      } else {
        const saved = deps.sshConfigs().find((c) => c.id === sshConfig)?.saveSecret ?? false;
        // oxlint-disable-next-line no-await-in-loop -- the saved flag is read before prompting, and the answer is needed before a secret can be stored
        const answer = await deps.askSecret(e.message, saved);
        if (!answer) throw e;
        // oxlint-disable-next-line no-await-in-loop -- the secret must be stored before the next `start` attempt
        await deps.setSecret(sshConfig, answer.secret, answer.save);
      }
    }
  }
}
