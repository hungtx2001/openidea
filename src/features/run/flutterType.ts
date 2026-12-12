/** Flutter run configurations: `flutter run` on the pinned device, else the toolbar's. */
import type { RunConfigTypeContribution } from "@/workbench/contributions";
import { commandName } from "./commandName";
import { formatArgs, parseArgs } from "./configs";

const DEFAULT_ENTRY = "lib/main.dart";

/** The entrypoint and device `flutter run` arguments name, and the rest of the arguments. */
function parseFlutterRun(args: readonly string[]): { entry: string | null; device: string | null; rest: string[] } {
  let entry: string | null = null;
  let device: string | null = null;
  const rest: string[] = [];
  for (let i = args[0] === "run" ? 1 : 0; i < args.length; i++) {
    const arg = args[i]!;
    const option = /^(?:-[td]|--(?:target|device-id)(?:=.*)?)$/.exec(arg)?.[0];
    if (!option) {
      rest.push(arg);
      continue;
    }
    const at = option.indexOf("=");
    const value = (at < 0 ? args[++i] : option.slice(at + 1)) || null;
    if (option === "-t" || option.startsWith("--target")) entry = value;
    else device = value;
  }
  return { entry, device, rest };
}

const MODES = new Set(["--debug", "--profile", "--release"]);

/** The executable of Flutter / Dart commands: the one place that picks it. */
export const dartTool = (flutter: boolean) => (flutter ? "flutter" : "dart");

export const flutterType: RunConfigTypeContribution = {
  id: "flutter",
  label: "Flutter",
  icon: "project-flutter",
  description: "Run a Flutter app on a device",
  defaults: { entry: DEFAULT_ENTRY },
  fields: [
    { key: "entry", label: "Dart entrypoint", mono: true, browse: "file", placeholder: DEFAULT_ENTRY },
    {
      key: "device",
      label: "Device",
      mono: true,
      placeholder: "The device selected in the toolbar",
      hint: "A device id pins this configuration to that device",
    },
    {
      key: "mode",
      label: "Build mode",
      control: "select",
      options: [
        { value: "", label: "Debug" },
        { value: "profile", label: "Profile" },
        { value: "release", label: "Release" },
      ],
    },
    { key: "flavor", label: "Build flavor", mono: true, placeholder: "e.g. dev" },
    {
      key: "arguments",
      control: "arguments",
      label: "Additional run args",
      mono: true,
      placeholder: "e.g. --dart-define=KEY=value",
    },
    {
      key: "attachArgs",
      label: "Additional attach args",
      mono: true,
      hint: "Passed to flutter attach by Flutter Attach",
    },
  ],
  commandLine: (p) => ({
    command: p.executable || dartTool(true),
    args: [
      "run",
      "-t",
      p.entry?.trim() || DEFAULT_ENTRY,
      ...(p.device?.trim() ? ["-d", p.device.trim()] : []),
      ...(p.mode === "profile" || p.mode === "release" ? [`--${p.mode}`] : []),
      ...(p.flavor?.trim() ? [`--flavor=${p.flavor.trim()}`] : []),
      ...parseArgs(p.arguments ?? ""),
    ],
  }),
  paramsFrom(c) {
    if (commandName(c.command) !== "flutter" || c.args[0] !== "run") return null;
    const { entry, device, rest } = parseFlutterRun(c.args);
    let mode = "";
    let flavor = "";
    const other: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (MODES.has(arg)) mode = arg === "--debug" ? "" : arg.slice(2);
      else if (arg === "--flavor") flavor = rest[++i] ?? "";
      else if (arg.startsWith("--flavor=")) flavor = arg.slice("--flavor=".length);
      else other.push(arg);
    }
    return {
      entry: entry ?? DEFAULT_ENTRY,
      ...(device ? { device } : {}),
      ...(mode ? { mode } : {}),
      ...(flavor ? { flavor } : {}),
      ...(c.command !== "flutter" ? { executable: c.command } : {}),
      arguments: formatArgs(other),
    };
  },
  async prepareLaunch(config) {
    // As the Flutter plugin runs apps: hot reload and DevTools go through the JSON protocol.
    const machine = config.args[0] === "run" && !config.args.includes("--machine") ? ["--machine"] : [];
    return { ...config, args: [...config.args, ...machine] };
  },
};
