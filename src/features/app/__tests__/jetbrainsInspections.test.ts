import { expect, it } from "vitest";
import { parseJetBrainsInspections } from "../jetbrainsInspections";

const strict =
  '<profile version="1.0">' +
  '<option name="myName" value="Strict" />' +
  '<inspection_tool class="PyPep8Inspection" enabled="true" level="WEAK WARNING" enabled_by_default="true">' +
  '<option name="ignoredErrors"><list><option value="E501" /><option value="W5" /></list></option>' +
  "</inspection_tool>" +
  '<inspection_tool class="PyUnresolvedReferencesInspection" enabled="false" level="WARNING" enabled_by_default="false" />' +
  "</profile>";

it("turns a named profile into an IDE-level copy, and lists what has no counterpart", () => {
  const result = parseJetBrainsInspections({ "inspection/Strict.xml": strict, "inspection/bad.xml": "<oops" }, {});
  expect(result.writes).toEqual([
    [
      "inspections.ideProfiles",
      {
        strict: {
          name: "Strict",
          overrides: {
            "lsp:ruff:E501": { enabled: false },
            "lsp:pylsp:E501": { enabled: false },
          },
        },
      },
    ],
  ]);
  expect(result.profiles).toEqual([{ name: "Strict", count: 1, id: "ide:strict", replaces: false }]);
  expect(result.unmapped).toEqual(["PyPep8Inspection: W5", "PyUnresolvedReferencesInspection"]);
  expect(result.invalid).toEqual(["bad.xml"]);
});

it("merges Default into the Default profile and replaces an earlier import by name", () => {
  const current = {
    default: { "builtin:syntax": { enabled: false } },
    ideProfiles: { strict: { name: "Strict", overrides: { "builtin:syntax": { enabled: false } } } },
  };
  const def =
    '<profile version="1.0"><option name="myName" value="Default" />' +
    '<inspection_tool class="PyPackageRequirementsInspection" enabled="false" level="WARNING" enabled_by_default="false" /></profile>';
  const result = parseJetBrainsInspections({ "inspection/Default.xml": def, "inspection/Strict.xml": strict }, current);
  expect(result.profiles.map((p) => [p.name, p.replaces])).toEqual([
    ["Default", undefined],
    ["Strict", true],
  ]);
  const writes = Object.fromEntries(result.writes);
  expect(writes["inspections.default"]).toEqual({
    "builtin:syntax": { enabled: false },
    "builtin:python-requirements": { enabled: false, severity: "warning" },
  });
  const customs = writes["inspections.ideProfiles"] as Record<string, { overrides: object }>;
  expect(Object.keys(customs)).toEqual(["strict"]);
  expect(customs.strict!.overrides).not.toHaveProperty("builtin:syntax");
});
