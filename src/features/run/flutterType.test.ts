import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { supportsHotReload } from "./flutterHotReload";
import { flutterType } from "./flutterType";

const config = (args: string[]): RunConfig => ({
  id: "flutter:run",
  name: "flutter run",
  kind: "flutter",
  command: "flutter",
  args: ["run", "-t", "lib/main.dart", ...args],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
});

describe("Flutter run configurations", () => {
  it("builds the command line from the form and reads it back", () => {
    const params = {
      entry: "lib/dev.dart",
      device: "chrome",
      mode: "profile",
      flavor: "dev",
      arguments: "--dart-define=KEY=value",
    };
    const line = flutterType.commandLine(params)!;
    expect(line).toEqual({
      command: "flutter",
      args: ["run", "-t", "lib/dev.dart", "-d", "chrome", "--profile", "--flavor=dev", "--dart-define=KEY=value"],
    });
    expect(flutterType.paramsFrom!({ ...config([]), ...line })).toEqual(params);
    expect(flutterType.commandLine({ entry: "lib/main.dart", mode: "" })!.args).toEqual(["run", "-t", "lib/main.dart"]);
  });

  it("hot reloads only in debug mode", () => {
    const withMode = (mode: string) => ({ ...config([]), ...flutterType.commandLine({ mode, flavor: "dev" })! });
    expect(supportsHotReload(withMode(""))).toBe(true);
    expect(supportsHotReload(withMode("profile"))).toBe(false);
    expect(supportsHotReload(withMode("release"))).toBe(false);
  });

  it("reproduces the command line of an imported Flutter plugin configuration", () => {
    // What the JetBrains importer stores for a configuration with Additional attach args.
    const params = {
      entry: "lib/main_dev.dart",
      flavor: "dev",
      arguments: '--dart-define=API="https://dev.example" --verbose',
      attachArgs: "--debug-port 9000",
    };
    expect(flutterType.commandLine(params)!.args).toEqual([
      "run",
      "-t",
      "lib/main_dev.dart",
      "--flavor=dev",
      "--dart-define=API=https://dev.example",
      "--verbose",
    ]);
  });

  it("reads the build mode and flavor from any spelling", () => {
    const params = flutterType.paramsFrom!(config(["--debug", "--flavor", "staging", "--release", "-v"]));
    expect(params).toEqual({ entry: "lib/main.dart", mode: "release", flavor: "staging", arguments: "-v" });
  });

  it("reads the = spellings back into the form without repeating them on save", () => {
    const args = ["run", "--target=lib/dev.dart", "--device-id=chrome", "--dart-define=CFG=dev.dart"];
    const params = flutterType.paramsFrom!({ ...config([]), args })!;
    expect(params).toEqual({ entry: "lib/dev.dart", device: "chrome", arguments: "--dart-define=CFG=dev.dart" });
    expect(flutterType.commandLine(params)!.args).toEqual([
      "run",
      "-t",
      "lib/dev.dart",
      "-d",
      "chrome",
      "--dart-define=CFG=dev.dart",
    ]);
  });
});
