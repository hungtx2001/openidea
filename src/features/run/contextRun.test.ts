import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { menuGroupItems, registerMenuGroup } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import { choiceItems, contextMenuItems, projectContext } from "./contextRun";
import { OPTIMISTIC, produceContext, produceContextChoices } from "./producers";
import { gutterTestState, markerIcon, targetMenuItems } from "./runGutter";
import { useRun } from "./store";
import type { RunTarget } from "./targets";
import { TestResults } from "./testing";
import { clearTestStates, recordTestStates } from "./testing/states";

const ROOT = "/work/app";
const SCRATCHES = "/Users/me/scratches";

const npmTest: RunConfig = {
  id: "npm:test",
  name: "test",
  kind: "npm",
  command: "npm",
  args: ["run", "test"],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
};

type Item = ReturnType<typeof contextMenuItems>[number];
// Flattens "More Run/Debug" so its entries read in menu order.
const labels = (items: Item[]): string[] =>
  items.flatMap((i) =>
    i.kind === "action"
      ? [`${i.action}|${i.label}|${i.icon}`]
      : i.kind === undefined || i.kind === "item"
        ? "submenu" in i && i.submenu
          ? labels(i.submenu)
          : [i.label]
        : [i.kind],
  );

describe("run context menu group", () => {
  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [npmTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
  });

  it("editor: Run / Debug '<file>' and More Run/Debug › Modify Run Configuration… for a runnable scratch", () => {
    const items = contextMenuItems("editor", { paths: [`${SCRATCHES}/hi.ts`], text: "console.log(123)", line: 0 });
    expect(labels(items)).toEqual([
      "run.runContext|Run 'hi.ts'|run",
      "run.modifyContext|Modify Run Configuration…|edit",
    ]);
    // The actions get the context (path + caret line), so the menu runs what it shows.
    expect(items[0]).toMatchObject({ arg: { path: `${SCRATCHES}/hi.ts`, line: 0, dir: false } });
  });

  it("editor: offers Run / Debug '<script>' on a package.json script line", () => {
    const text = '{\n  "scripts": {\n    "dev": "vite",\n    "build": "vite build"\n  }\n}\n';
    // Line 2 (0-based) is the "dev" entry.
    const items = contextMenuItems("editor", { paths: [`${ROOT}/package.json`], text, line: 2 });
    expect(items.map((i) => ("label" in i ? i.label : i.kind))).toEqual(["Run 'dev'"]);
    expect(items[0]).toMatchObject({ icon: "run" });
    // Other lines get the usual menu.
    const other = contextMenuItems("editor", { paths: [`${ROOT}/package.json`], text, line: 0 });
    expect(other.map((i) => ("label" in i ? i.label : i.kind))).not.toContain("Run 'dev'");
  });

  it("editor: the element at the caret names the entries", () => {
    const text = "describe('math', () => {\n  it('adds', () => {\n    expect(1).toBe(1);\n  });\n});\n";
    const at = (line: number) => contextMenuItems("editor", { paths: [`${ROOT}/src/m.test.ts`], text, line })[0];
    expect(at(2)).toMatchObject({ label: "Run 'math > adds'" });
    expect(at(0)).toMatchObject({ label: "Run 'math'" });
  });

  it("tabs and the project view use the file, not the caret", () => {
    const text = "describe('math', () => {\n  it('adds', () => {});\n});\n";
    const tab = contextMenuItems("editorTab", { paths: [`${ROOT}/src/m.test.ts`], text, line: 1 });
    expect(tab[0]).toMatchObject({ label: "Run 'm.test.ts'" });
    const view = contextMenuItems("projectView", { paths: [`${ROOT}/src/m.test.ts`], dirs: [false] });
    expect(view[1]).toMatchObject({ label: "More Run Options" });
  });

  it("project view: test directories", () => {
    const items = contextMenuItems("projectView", { paths: [`${ROOT}/src/__tests__`], dirs: [true] });
    expect(items[0]).toMatchObject({ label: "Run 'Tests in '__tests__''", arg: { dir: true } });
    expect(contextMenuItems("projectView", { paths: [`${ROOT}/src/components`], dirs: [true] })).toEqual([]);
  });

  it("project view: Run / Debug '<project>' on a .NET project file (#5635)", () => {
    const items = contextMenuItems("projectView", { paths: [`${ROOT}/src/App/App.csproj`], dirs: [false] });
    expect(items[0]).toMatchObject({
      action: "run.runContext",
      label: "Run 'App'",
      icon: "run",
      arg: { path: `${ROOT}/src/App/App.csproj`, dir: false },
    });
    // A solution or a shared props file gets no Run / Debug entries.
    expect(contextMenuItems("projectView", { paths: [`${ROOT}/src/App/App.sln`], dirs: [false] })).toEqual([]);
    expect(contextMenuItems("projectView", { paths: [`${ROOT}/Directory.Build.props`], dirs: [false] })).toEqual([]);
  });

  it("routes an attached Spring Boot main and its tests through the member's Maven build", () => {
    const member = "/work/spring";
    const project = useProject.getState().project!;
    useProject.setState({ project: { ...project, workspace: { version: 1, name: "app", projects: [ROOT, member] } } });
    const maven: RunConfig = { ...npmTest, kind: "maven", command: "mvn", args: ["test"] };
    useRun.setState({
      configs: [
        { ...maven, id: "maven:test" },
        { ...maven, id: "member:test", cwd: member },
      ],
    });
    const content = [
      "package demo;",
      "import org.springframework.boot.SpringApplication;",
      "import org.springframework.boot.autoconfigure.SpringBootApplication;",
      "@SpringBootApplication",
      "public class App {",
      "  public static void main(String[] args) { SpringApplication.run(App.class, args); }",
      "}",
    ].join("\n");
    const main = { ...projectContext(), path: `${member}/src/main/java/demo/App.java`, content, line: 5 };
    expect(produceContext(main, OPTIMISTIC)?.config).toMatchObject({
      kind: "spring-boot",
      module: member,
      args: ["-cp", "${classpath}", "demo.App"],
    });
    expect(
      produceContext(
        {
          ...main,
          path: `${member}/src/test/java/demo/AppTest.java`,
          content: "package demo;\nclass AppTest {\n  @Test\n  void starts() {}\n}",
          line: 3,
        },
        OPTIMISTIC,
      )?.config,
    ).toMatchObject({
      kind: "maven",
      cwd: member,
      args: [
        "test",
        "-Dtest=demo.AppTest#starts",
        "-Dsurefire.failIfNoSpecifiedTests=false",
        "-DskipTests=false",
        "-Dmaven.test.skip=false",
      ],
    });
    expect(produceContext({ ...main, path: `${ROOT}/src/main/java/demo/App.java` }, OPTIMISTIC)?.config).toMatchObject({
      kind: "spring-boot",
      module: "",
    });
  });

  it("shows nothing when no producer matches or for several paths", () => {
    expect(contextMenuItems("editor", { paths: [`${ROOT}/README.md`], text: "# hi", line: 0 })).toEqual([]);
    expect(contextMenuItems("projectView", { paths: [`${ROOT}/a.js`, `${ROOT}/b.js`], dirs: [false, false] })).toEqual(
      [],
    );
    useProject.setState({ project: null });
    expect(contextMenuItems("editor", { paths: [`${SCRATCHES}/hi.ts`], text: "", line: 0 })).toEqual([]);
  });
});

describe("menuGroupItems", () => {
  it("collects contributed groups in order, each followed by a separator", () => {
    const off = [
      registerMenuGroup({ id: "b", menus: ["editor"], order: 2, items: () => [{ label: "B" }] }),
      registerMenuGroup({ id: "a", menus: ["editor", "editorTab"], order: 1, items: () => [{ label: "A" }] }),
      registerMenuGroup({ id: "empty", menus: ["editor"], items: () => [] }),
      registerMenuGroup({
        id: "broken",
        menus: ["editor"],
        items: () => {
          throw new Error("x");
        },
      }),
    ];
    const prev = console.error;
    console.error = () => {};
    try {
      expect(menuGroupItems("editor", { paths: ["/a"] })).toEqual([
        { label: "A" },
        { kind: "separator" },
        { label: "B" },
        { kind: "separator" },
      ]);
      expect(menuGroupItems("editorTab", { paths: ["/a"] })).toEqual([{ label: "A" }, { kind: "separator" }]);
      expect(menuGroupItems("projectView", { paths: ["/a"] })).toEqual([]);
    } finally {
      console.error = prev;
      off.forEach((d) => d());
    }
    expect(menuGroupItems("editor", { paths: ["/a"] })).toEqual([]);
  });
});

describe("run gutter popup", () => {
  const unit: RunConfig = { ...npmTest, id: "npm:test:unit", name: "npm run test:unit", args: ["run", "test:unit"] };
  const text = "describe('math', () => {\n  it('adds', () => {\n  });\n});\n";
  const adds: RunTarget = { line: 1, kind: "test", name: "math > adds", path: ["math", "adds"] };
  const itemLabels = (items: MenuItem[]): string[] =>
    items.map((i) =>
      i.kind === "separator" ? "---" : "label" in i ? `${i.label}${"submenu" in i && i.submenu ? " ▸" : ""}` : "",
    );

  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [npmTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
    clearTestStates();
  });

  it("ends with Modify Run Configuration… after the executors", () => {
    const items = targetMenuItems(adds, `${ROOT}/src/m.test.ts`, text);
    expect(itemLabels(items)).toEqual(["Run 'math > adds'", "---", "Modify Run Configuration…"]);
  });

  it("lists each matching test configuration when several match", () => {
    useRun.setState({ configs: [npmTest, unit] });
    const items = targetMenuItems(adds, `${ROOT}/src/m.test.ts`, text);
    expect(itemLabels(items).slice(0, 1)).toEqual(["Run 'math > adds' ▸"]);
    const run = items[0] as Extract<MenuItem, { submenu?: MenuItem[] }>;
    expect(run.submenu!.map((i) => ("shortcut" in i ? i.shortcut : null))).toEqual(["test", "npm run test:unit"]);
    // ⌃⇧R's chooser lists the same, under a header.
    expect(
      choiceItems(
        produceContextChoices(
          { path: `${ROOT}/src/m.test.ts`, root: ROOT, configs: [npmTest, unit], content: text, line: 1 },
          OPTIMISTIC,
        ),
      )[0],
    ).toEqual({
      kind: "header",
      label: "Choose configuration to run",
    });
  });

  it("icons follow the last test result", () => {
    const path = `${ROOT}/src/m.test.ts`;
    expect(markerIcon("test", gutterTestState(adds, path))).toBe("gutter-run");
    const r = new TestResults();
    r.apply([{ type: "result", path: ["src/m.test.ts", "math", "adds"], status: "failed" }]);
    recordTestStates(r);
    expect(markerIcon("test", gutterTestState(adds, path))).toBe("gutter-run-failed");
    expect(markerIcon("suite", gutterTestState({ ...adds, kind: "suite", name: "math", path: ["math"] }, path))).toBe(
      "gutter-run-failed",
    );
    // `main` targets never show results.
    expect(gutterTestState({ line: 0, kind: "main", name: "main", path: [] }, path)).toBeNull();
  });

  it("icons of Kotlin tests whose names differ in parentheses follow their own results", () => {
    const path = `${ROOT}/src/test/kotlin/ParserTest.kt`;
    const test = (name: string): RunTarget => ({ line: 1, kind: "test", name, path: ["ParserTest", name] });
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["com.acme.ParserTest", "parse (valid input)"], status: "passed" },
      { type: "result", path: ["com.acme.ParserTest", "parse (empty input)"], status: "failed" },
    ]);
    recordTestStates(r);
    expect(markerIcon("test", gutterTestState(test("parse (valid input)"), path))).toBe("gutter-run-passed");
    expect(markerIcon("test", gutterTestState(test("parse (empty input)"), path))).toBe("gutter-run-failed");
  });
});

describe("Go tests in the project view", () => {
  const goTest: RunConfig = {
    ...npmTest,
    id: "go:test",
    name: "go test ./...",
    kind: "go",
    command: "go",
    args: ["test", "./..."],
  };
  const view = (path: string, dir: boolean) =>
    labels(contextMenuItems("projectView", { paths: [path], dirs: [dir] })).filter((l) => !l.startsWith("run.modify"));

  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [goTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
  });

  it("a package directory and the module root: Run / Debug 'go test <package>/...'", () => {
    expect(view(`${ROOT}/cart`, true)).toEqual(["run.runContext|Run 'go test cart/...'|run"]);
    expect(view(ROOT, true)[0]).toBe("run.runContext|Run 'go test ./...'|run");
    expect(view(`${ROOT}/cart/testdata`, true)).toEqual([]);
  });
});

describe("Run with Fuzzing", () => {
  const goTest: RunConfig = {
    ...npmTest,
    id: "go:test",
    name: "go test ./...",
    kind: "go",
    command: "go",
    args: ["test", "./..."],
  };
  const text = "package parse\nfunc TestParse(t *testing.T) {}\nfunc FuzzParse(f *testing.F) {\n}\n";
  const path = `${ROOT}/parse/parse_test.go`;
  const target = (line: number, name: string): RunTarget => ({ line, kind: "test", name, path: [name] });
  const itemLabels = (items: MenuItem[]) => items.map((i) => ("label" in i ? (i.label ?? "") : "---"));

  beforeEach(() => {
    useProject.setState({ project: { name: "app", root: ROOT, trusted: true, isGit: false, settings: {} } as never });
    useRun.setState({ configs: [goTest], loaded: true });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], loaded: false });
  });

  it("the gutter offers it on a Fuzz function, after Run and Debug", () => {
    expect(itemLabels(targetMenuItems(target(2, "FuzzParse"), path, text))).toEqual([
      "Run 'FuzzParse in parse'",
      "Run 'FuzzParse in parse' with Fuzzing",
      "---",
      "Modify Run Configuration…",
    ]);
    expect(itemLabels(targetMenuItems(target(1, "TestParse"), path, text)).some((l) => /Fuzzing/.test(l))).toBe(false);
  });

  it("the editor menu offers it under More Run/Debug at a Fuzz function only", () => {
    const at = (line: number) => labels(contextMenuItems("editor", { paths: [path], text, line }));
    expect(at(2)).toContain("Run 'FuzzParse in parse' with Fuzzing");
    expect(at(1).some((l) => /Fuzzing/.test(l))).toBe(false);
    expect(
      labels(contextMenuItems("projectView", { paths: [path], dirs: [false] })).some((l) => /Fuzzing/.test(l)),
    ).toBe(false);
  });
});
