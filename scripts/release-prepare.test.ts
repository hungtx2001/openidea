// @vitest-environment node
import { describe, expect, it } from "vitest";
import { cargoVersion, parseVersion, setCargoVersion, setJsonVersion } from "./release-prepare.ts";

describe("versions", () => {
  it("accepts x.y.z with or without a leading v", () => {
    expect(parseVersion("0.1.38")).toBe("0.1.38");
    expect(parseVersion("v0.1.38")).toBe("0.1.38");
    expect(() => parseVersion("0.1")).toThrow();
    expect(() => parseVersion(undefined)).toThrow();
  });

  it("changes only the workspace version in Cargo.toml", () => {
    const toml = [
      "[workspace]",
      'members = ["crates/*"]',
      "",
      "[workspace.package]",
      'authors = ["a"]',
      'version = "0.1.37"',
      'edition = "2024"',
      "",
      "[workspace.dependencies]",
      'foo = { version = "0.1.37" }',
      "",
    ].join("\n");
    expect(cargoVersion(toml)).toBe("0.1.37");
    const next = setCargoVersion(toml, "0.1.38");
    expect(cargoVersion(next)).toBe("0.1.38");
    expect(next).toContain('foo = { version = "0.1.37" }');
    expect(next.split("\n")).toHaveLength(toml.split("\n").length);
  });

  it("keeps a JSON file's formatting", () => {
    const json = '{\n  "name": "openidea",\n  "version": "0.1.37",\n  "private": true\n}\n';
    expect(setJsonVersion(json, "0.1.38")).toBe(json.replace("0.1.37", "0.1.38"));
  });
});
