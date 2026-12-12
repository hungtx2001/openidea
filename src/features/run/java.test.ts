import { beforeEach, describe, expect, it } from "vitest";
import type { JavaLaunchInfo, RunConfig, TestCaseReport } from "@/platform/ipc";
import { formatCompileErrors, parseJavaArgs, resolveJavaCommand, SERVER_LOG_VM_ARGS } from "@/platform/javaLaunch";
import { useProject } from "@/platform/project";
import { applicationConfig, jvmModuleDir, jvmTestConfig } from "./application";
import { frameworkFor } from "./testing";
import { rerunFailedConfig } from "./testing/rerun";
import { buildRows } from "./ConfigChooser";
import { firstTopLevelType, jvmMainCandidates, scanJvmTargets } from "./jvmTargets";
import { adoptTemporary, applyTestReports, MAX_TEMPORARY, saveTemporary, testReportEvents, useRun } from "./store";
import { jvmParser, TestResults } from "./testing";
import { detectRunTargets, targetConfig } from "./targets";

const cfg = (over: Partial<RunConfig> & { id: string; kind: string }): RunConfig => ({
  name: over.id,
  command: over.kind === "maven" ? "./mvnw" : over.kind,
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  ...over,
});

const pick = (src: string, rel: string, kotlin = false) =>
  scanJvmTargets(src, rel, kotlin).map((t) => [t.line, t.kind, t.className, t.method ?? null, t.spring ?? false]);

describe("scanJvmTargets (Java)", () => {
  it("finds a Spring Boot main with annotations on earlier lines", () => {
    const src = [
      "package com.example.demo;", // 0
      "",
      "import org.springframework.boot.SpringApplication;",
      "",
      "@SpringBootApplication(", // 4
      '    scanBasePackages = "com.example" // not a ) here',
      ")",
      "public class SpringDemoApplication {", // 7
      "  /* public static void main(String[] args) in a comment */",
      '  static String s = "void main(String[] a) {";',
      "  public static void", // 10
      "  main(",
      "      final String... args) {",
      "    SpringApplication.run(SpringDemoApplication.class, args);",
      "  }",
      "}",
    ].join("\n");
    expect(pick(src, "src/main/java/com/example/demo/SpringDemoApplication.java")).toEqual([
      [11, "main", "com.example.demo.SpringDemoApplication", null, true],
    ]);
  });

  it("ignores non-main methods named main and Java 25 instance mains count", () => {
    expect(pick("class A {\n  int main(String[] a) { return 0; }\n  static void main(int x) {}\n}", "A.java")).toEqual(
      [],
    );
    expect(pick("class B {\n  void main() {}\n}", "B.java")).toEqual([[1, "main", "B", null, false]]);
  });

  it("a Java 25 compact source file's top-level main runs the file's implicit class", () => {
    const src = "// Run: java Hi.java\nenum Day { MONDAY }\n\nvoid main() {\n  IO.println(Day.MONDAY);\n}\n";
    expect(pick(src, "examples/Hi.java")).toEqual([[3, "main", "Hi", null, false]]);
    expect(scanJvmTargets(src, "examples/Hi.java", false)[0]).toMatchObject({ instance: true, compact: true });
    expect(pick("static void main(String[] args) {}\nvoid helper() {}", "Tool.java")).toEqual([
      [0, "main", "Tool", null, false],
    ]);
    expect(pick("void helper() {}\nint main(String[] a) { return 0; }", "Tool.java")).toEqual([]);
  });

  it("finds JUnit tests, nested @Nested classes and multi-line annotations", () => {
    const src = [
      "package a.b;", // 0
      "class OrderTest {", // 1
      "  @Test",
      "  void plain() {}", // 3
      "  @ParameterizedTest(",
      '      name = "{0}")',
      "  @ValueSource(ints = {1, 2})",
      "  void param(int x) {", // 7
      "    Runnable r = new Runnable() { public void run() {} };",
      "  }",
      "  void helper() {}",
      "  @Nested",
      "  class WhenEmpty {", // 12
      "    @org.junit.jupiter.api.Test void fails() {}", // 13
      "  }",
      "  static class Fixture {",
      "    @Test void inner() {}", // 16
      "  }",
      "}",
    ].join("\n");
    expect(pick(src, "src/test/java/a/b/OrderTest.java")).toEqual([
      [1, "suite", "a.b.OrderTest", null, false],
      [3, "test", "a.b.OrderTest", "plain", false],
      [7, "test", "a.b.OrderTest", "param", false],
      [12, "suite", "a.b.OrderTest$WhenEmpty", null, false],
      [13, "test", "a.b.OrderTest$WhenEmpty", "fails", false],
      [15, "suite", "a.b.OrderTest$Fixture", null, false],
      [16, "test", "a.b.OrderTest$Fixture", "inner", false],
    ]);
  });

  it("recognizes test targets named with non-ASCII (Chinese) identifiers", () => {
    const src = [
      "package a.b;", // 0
      "import org.junit.jupiter.api.Test;",
      "public class GutterTest {", // 2
      "  @Test public void 蚂蚁拉取订单测试() {}", // 3
      "  @Test public void test报价() {}", // 4
      "  @Test public void englishMethodName() {}", // 5
      "}",
      "class 出票联盟测试 {", // 7
      "  @Test public void englishMethodName() {}", // 8
      "}",
    ].join("\n");
    expect(pick(src, "src/test/java/a/b/GutterTest.java")).toEqual([
      [2, "suite", "a.b.GutterTest", null, false],
      [3, "test", "a.b.GutterTest", "蚂蚁拉取订单测试", false],
      [4, "test", "a.b.GutterTest", "test报价", false],
      [5, "test", "a.b.GutterTest", "englishMethodName", false],
      [7, "suite", "a.b.出票联盟测试", null, false],
      [8, "test", "a.b.出票联盟测试", "englishMethodName", false],
    ]);
  });

  it("treats the public void methods of a TestNG class-level @Test as tests", () => {
    const src = [
      "package a.b;", // 0
      "import org.testng.annotations.*;",
      '@Test(groups = "unit")',
      "public class PriceTest {", // 3
      "  @BeforeMethod public void setUp() {}",
      "  public void rounds() {}", // 5
      '  @Test(dataProvider = "rows")',
      "  public void parses(String row) {}", // 7
      "  @DataProvider public Object[][] rows() { return null; }",
      '  @DataProvider(name = "more") public void notATest() {}',
      "  void packagePrivate() {}",
      "  private void util() {}",
      "  public static void shared() {}",
      "  public int value() { return 1; }",
      "}",
    ].join("\n");
    expect(pick(src, "src/test/java/a/b/PriceTest.java")).toEqual([
      [3, "suite", "a.b.PriceTest", null, false],
      [5, "test", "a.b.PriceTest", "rounds", false],
      [7, "test", "a.b.PriceTest", "parses", false],
    ]);
  });
});

describe("firstTopLevelType", () => {
  it("is the first top-level class, interface, enum, record or annotation, with the package", () => {
    const src = [
      "package demo;",
      "import java.util.List; // class Commented {}",
      '/* enum Old {} */ @Tag(type = List.class, name = "class Str")',
      "interface Shape { class Nested {} }",
      "public class Test { public static void main(String[] args) {} }",
    ].join("\n");
    expect(firstTopLevelType(src)).toBe("demo.Shape");
    expect(firstTopLevelType("record Point(int x) {}\nclass Test {}")).toBe("Point");
    expect(firstTopLevelType("@interface Marker {}\nclass Test {}")).toBe("Marker");
    expect(firstTopLevelType("void main() {\n  IO.println(1);\n}\n")).toBeNull();
  });
});

describe("scanJvmTargets (Kotlin)", () => {
  it("top-level main runs the file facade, objects and companions with @JvmStatic", () => {
    expect(pick("package app\n\nfun main(args: Array<String>) {}", "src/main/kotlin/app/server.kt", true)).toEqual([
      [2, "main", "app.ServerKt", null, false],
    ]);
    expect(pick('@file:JvmName("Boot")\npackage app\nfun main() {}', "src/main/kotlin/app/x.kt", true)).toEqual([
      [2, "main", "app.Boot", null, false],
    ]);
    const companion = [
      "package app",
      "@SpringBootApplication",
      "class Demo",
      "class Tool {",
      "  companion object {",
      "    @JvmStatic",
      "    fun main(args: Array<String>) {}", // 6
      "  }",
      "}",
      "object Cli { @JvmStatic fun main(args: Array<String>) {} }", // 9
    ].join("\n");
    expect(pick(companion, "src/main/kotlin/app/Tool.kt", true)).toEqual([
      [6, "main", "app.Tool", null, false],
      [9, "main", "app.Cli", null, false],
    ]);
  });

  it("finds backticked test names", () => {
    const kt = "class CalcTest {\n  @Test\n  fun `adds numbers`() {}\n}";
    expect(pick(kt, "src/test/kotlin/CalcTest.kt", true)).toEqual([
      [0, "suite", "CalcTest", null, false],
      [2, "test", "CalcTest", "adds numbers", false],
    ]);
  });
});

describe("application configurations", () => {
  const maven = [cfg({ id: "maven:test", kind: "maven", args: ["test"], isTest: true })];

  it("derives the module directory", () => {
    expect(jvmModuleDir("src/main/java/a/App.java")).toBe("");
    expect(jvmModuleDir("services/api/src/test/kotlin/a/T.kt")).toBe("services/api");
    expect(jvmModuleDir("odd/App.java", [cfg({ id: "m", kind: "maven", cwd: "odd" })])).toBe("odd");
  });

  it("takes the innermost module the build model knows, like IDEA's file index", () => {
    const modules = ["", "/w/billing", "/w/billing/modules/core", "legacy"];
    // `sourceSets.main.java.srcDirs = ['src']`: no `src/main/java` to guess from.
    expect(jvmModuleDir("legacy/src/a/App.java", [], modules)).toBe("legacy");
    expect(jvmModuleDir("/w/billing/modules/core/src/main/java/a/App.java", [], modules)).toBe(
      "/w/billing/modules/core",
    );
    // A module the model does not know yet (before the first sync): the source layout.
    expect(jvmModuleDir("services/api/src/main/java/a/App.java", [], modules)).toBe("services/api");
  });

  it("routes Kotlin facade and @file:JvmName Application configurations to Kotlin", () => {
    for (const className of ["org.example.MainKt", "org.example.CustomFacade"]) {
      expect(applicationConfig({ className }, "src/main/kotlin/Main.kt")).toMatchObject({
        args: ["-cp", "${classpath}", className],
      });
    }
  });

  it("creates an Application / Spring Boot config named after the class", () => {
    const rel = "src/main/java/com/example/demo/SpringDemoApplication.java";
    const src =
      "package com.example.demo;\n@SpringBootApplication\nclass SpringDemoApplication {\n public static void main(String[] a) {}\n}";
    const main = detectRunTargets(src, rel).find((t) => t.kind === "main")!;
    const c = targetConfig(main, rel, maven, src)!;
    expect(c).toMatchObject({
      id: "application:com.example.demo.SpringDemoApplication",
      name: "SpringDemoApplication",
      kind: "spring-boot",
      command: "java",
      args: ["-cp", "${classpath}", "com.example.demo.SpringDemoApplication"],
      cwd: null,
      isTest: false,
    });
    expect(applicationConfig({ className: "a.Tool" }, "m/src/test/java/a/Tool.java")).toMatchObject({
      kind: "application",
      module: "m",
      cwd: null,
      args: ["-cp", "${testClasspath}", "a.Tool"],
    });
  });

  it("runs a main class as Spring Boot when the annotation carries @SpringBootApplication", () => {
    const rel = "src/main/java/shop/GatewayApp.java";
    const cloud =
      "package shop;\n@SpringCloudApplication\nclass GatewayApp {\n public static void main(String[] a) {}\n}";
    expect(
      targetConfig(
        detectRunTargets(cloud, rel).find((t) => t.kind === "main")!,
        rel,
        maven,
        cloud,
      ),
    ).toMatchObject({
      kind: "spring-boot",
    });
    // A project annotation: project detection found the application.
    const own = "package shop;\n@ShopApplication\nclass GatewayApp {\n public static void main(String[] a) {}\n}";
    const main = detectRunTargets(own, rel).find((t) => t.kind === "main")!;
    expect(targetConfig(main, rel, maven, own)).toMatchObject({ kind: "application" });
    const detected = { ...applicationConfig({ className: "shop.GatewayApp" }, rel), kind: "spring-boot" as const };
    expect(targetConfig(main, rel, [...maven, detected], own)).toMatchObject({
      id: "application:shop.GatewayApp",
      kind: "spring-boot",
    });
  });

  it("scopes Maven and Gradle test configs to a class or method", () => {
    const file = cfg({
      id: "f",
      kind: "maven",
      args: [
        "test",
        "-Dtest=OrderTest",
        "-Dsurefire.failIfNoSpecifiedTests=false",
        "-DskipTests=false",
        "-Dmaven.test.skip=false",
      ],
      isTest: true,
    });
    expect(jvmTestConfig(file, "a.OrderTest$Nested", "fails")).toMatchObject({
      name: "Nested.fails",
      args: [
        "test",
        "-Dtest=a.OrderTest$Nested#fails",
        "-Dsurefire.failIfNoSpecifiedTests=false",
        "-DskipTests=false",
        "-Dmaven.test.skip=false",
      ],
    });
    const gradle = cfg({ id: "g", kind: "gradle", args: ["test", "--tests", "*OrderTest"], isTest: true });
    expect(jvmTestConfig(gradle, "a.OrderTest", undefined)!.args).toEqual(["test", "--tests", "a.OrderTest"]);
  });
});

describe("JUnit through OpenIDEA's runner (Maven › Run tests using)", () => {
  const rel = "shop/src/test/java/a/OrderTest.java";
  const jupiter = `package a;
import org.junit.jupiter.api.Test;
class OrderTest {
  @Test
  void adds() {}
}`;
  const junit4 = jupiter.replace("org.junit.jupiter.api.Test", "org.junit.Test");
  const testng = jupiter.replace("org.junit.jupiter.api.Test", "org.testng.annotations.Test");
  const maven = [cfg({ id: "maven:test", kind: "maven", args: ["test"], cwd: "shop", isTest: true })];
  const gradle = [cfg({ id: "gradle:test", kind: "gradle", args: ["test"], cwd: "shop", isTest: true })];
  const target = (src: string, name: string) =>
    detectRunTargets(src, rel).find((t) => t.path.at(-1) === name || t.name === name)!;
  const useTests = (runTestsUsing: "ide" | "maven" | undefined) =>
    useProject.setState({
      settings: runTestsUsing ? { languages: { java: { maven: { runTestsUsing } } } } : undefined,
    } as never);
  beforeEach(() => useTests(undefined));

  it("runs a method or class of a Maven module with the runner on the test classpath, without Maven", () => {
    expect(targetConfig(target(jupiter, "adds"), rel, maven, jupiter)).toMatchObject({
      id: "junit:shop:a.OrderTest#adds",
      name: "OrderTest.adds",
      kind: "application",
      command: "java",
      args: ["-ea", "-cp", "${testClasspath}", "ai.openidea.junit.Runner", "a.OrderTest#adds"],
      module: "shop",
      cwd: "shop",
      isTest: true,
    });
    expect(targetConfig(target(jupiter, "OrderTest"), rel, maven, jupiter)!.args.at(-1)).toBe("a.OrderTest");
  });

  it("runs JUnit 4 tests with the runner too", () => {
    expect(targetConfig(target(junit4, "adds"), rel, maven, junit4)).toMatchObject({
      kind: "application",
      args: ["-ea", "-cp", "${testClasspath}", "ai.openidea.junit.Runner", "a.OrderTest#adds"],
    });
  });

  it("keeps Surefire for the Maven setting, TestNG and Gradle", () => {
    useTests("maven");
    expect(targetConfig(target(jupiter, "adds"), rel, maven, jupiter)!.kind).toBe("maven");
    expect(targetConfig(target(junit4, "adds"), rel, maven, junit4)!.kind).toBe("maven");
    useTests("ide");
    expect(targetConfig(target(testng, "adds"), rel, maven, testng)!.kind).toBe("maven");
    expect(targetConfig(target(jupiter, "adds"), rel, gradle, jupiter)!.kind).toBe("gradle");
  });

  it("reports through the JVM parser and reruns failed tests by selector", () => {
    const config = targetConfig(target(jupiter, "OrderTest"), rel, maven, jupiter)!;
    expect(frameworkFor(config)).toBe("jvm");
    const failed = rerunFailedConfig(config, [["a.OrderTest", "adds"], ["a.OrderTest$Nested", "b"], ["a.Other"]]);
    expect((failed as RunConfig).args).toEqual([
      "-ea",
      "-cp",
      "${testClasspath}",
      "ai.openidea.junit.Runner",
      "a.OrderTest#adds",
      "a.OrderTest$Nested#b",
      "a.Other",
    ]);
  });
});

describe("java compile errors", () => {
  const base: Omit<JavaLaunchInfo, "errors" | "errorCount" | "hints"> = {
    build: "withErrors",
    projectRoot: "/p",
    classPaths: [],
    modulePaths: [],
    outputDirs: [],
    writtenClasses: [],
    pathListSeparator: ":",
    javaHome: null,
    javaExec: null,
    shortenCommandLine: null,
  };

  it("lists the first errors, counts the rest and adds hints", () => {
    const report = formatCompileErrors({
      ...base,
      errors: [{ path: "/p/src/A.java", line: 72, column: 5, message: "The method getUsername() is undefined" }],
      errorCount: 3,
      hints: ["Install Lombok"],
    });
    expect(report).toBe(
      "/p/src/A.java:72:5: error: The method getUsername() is undefined\n" +
        "… and 2 more errors (see the Problems tool window)\nInstall Lombok\n",
    );
    expect(formatCompileErrors({ ...base, errors: [], errorCount: 0, hints: [] })).toBe("");
  });
});

describe("java command lines", () => {
  const info: JavaLaunchInfo = {
    build: "succeeded",
    projectRoot: "/p",
    classPaths: ["/p/target/classes", "/m2/a.jar"],
    modulePaths: [],
    outputDirs: ["/p/target/classes"],
    writtenClasses: [],
    pathListSeparator: ":",
    javaHome: "/jdk21",
    javaExec: "/jdk21/bin/java",
    shortenCommandLine: "none",
    errors: [],
    errorCount: 0,
    hints: [],
  };

  it("parses VM options, main class and program arguments", () => {
    expect(parseJavaArgs(["-Xmx1g", "--add-opens", "a/b=ALL", "-cp", "${classpath}", "a.Main", "-v", "x"])).toEqual({
      vmArgs: ["-Xmx1g", "--add-opens", "a/b=ALL"],
      mainClass: "a.Main",
      programArgs: ["-v", "x"],
      classpath: "runtime",
      explicitClasspath: null,
    });
    expect(parseJavaArgs(["-cp", "lib/*", "a.Main"]).explicitClasspath).toBe("lib/*");
    expect(parseJavaArgs(["-Dx=1"]).mainClass).toBeNull();
    // An argument file is expanded among the VM options, before the main class (#8815).
    expect(parseJavaArgs(["@C:\\opts.vmoptions", "-cp", "${classpath}", "a.Main"])).toMatchObject({
      vmArgs: ["@C:\\opts.vmoptions"],
      mainClass: "a.Main",
      classpath: "runtime",
    });
  });

  it("substitutes the classpath and the project JDK", () => {
    const c = applicationConfig({ className: "a.Main" }, "src/main/java/a/Main.java");
    const r = resolveJavaCommand({ ...c, args: ["-Dx=1", ...c.args, "arg"] }, info);
    expect(r.command).toBe("/jdk21/bin/java");
    expect(r.args).toEqual(["-Dx=1", "-cp", "/p/target/classes:/m2/a.jar", "a.Main", "arg"]);
    expect(
      resolveJavaCommand(c, { ...info, modulePaths: ["/m/x.jar"], pathListSeparator: ";" }).args.slice(0, 2),
    ).toEqual(["--module-path", "/m/x.jar"]);
  });

  it("colours a Spring Boot console unless the configuration sets the property", () => {
    const boot = (args: string[]) => ({
      ...applicationConfig({ className: "a.Main" }, "src/main/java/a/Main.java"),
      kind: "spring-boot" as const,
      args,
    });
    expect(resolveJavaCommand(boot(["-Xmx1g", "a.Main"]), info).args[0]).toBe("-Dspring.output.ansi.enabled=always");
    expect(resolveJavaCommand(boot(["-Dspring.output.ansi.enabled=never", "a.Main"]), info).args).toEqual([
      ...SERVER_LOG_VM_ARGS,
      "-Dspring.output.ansi.enabled=never",
      "a.Main",
    ]);
    const plain = applicationConfig({ className: "a.Main" }, "src/main/java/a/Main.java");
    expect(resolveJavaCommand(plain, info).args).not.toContain("-Dspring.output.ansi.enabled=always");
  });

  it("logs a Spring Boot web server's port when the application's logging config quiets Spring (#8963)", () => {
    const boot = (args: string[]) => ({
      ...applicationConfig({ className: "a.Main" }, "src/main/java/a/Main.java"),
      kind: "spring-boot" as const,
      args,
    });
    expect(resolveJavaCommand(boot(["a.Main"]), info).args).toEqual([
      "-Dspring.output.ansi.enabled=always",
      "-Dlogging.level.org.springframework.boot.web.embedded=INFO",
      "-Dlogging.level.org.springframework.boot.tomcat.TomcatWebServer=INFO",
      "-Dlogging.level.org.springframework.boot.jetty.JettyWebServer=INFO",
      "-Dlogging.level.org.springframework.boot.reactor.netty.NettyWebServer=INFO",
      "a.Main",
    ]);
    // The configuration's own level for one of these loggers wins; the others are still added.
    const own = ["-Dlogging.level.org.springframework.boot.web.embedded=WARN", "a.Main"];
    expect(resolveJavaCommand(boot(own), info).args).toEqual([
      "-Dspring.output.ansi.enabled=always",
      ...SERVER_LOG_VM_ARGS.slice(1),
      ...own,
    ]);
    // A level for an unrelated Spring Boot logger doesn't keep the web server's out.
    const other = ["-Dlogging.level.org.springframework.boot.autoconfigure=DEBUG", "a.Main"];
    expect(resolveJavaCommand(boot(other), info).args).toEqual([
      "-Dspring.output.ansi.enabled=always",
      ...SERVER_LOG_VM_ARGS,
      ...other,
    ]);
    // Only VM options count: the same text among the program arguments doesn't opt out.
    const program = ["a.Main", "-Dlogging.level.org.springframework.boot.web.embedded=WARN"];
    expect(resolveJavaCommand(boot(program), info).args).toEqual(expect.arrayContaining([...SERVER_LOG_VM_ARGS]));
    const plain = applicationConfig({ className: "a.Main" }, "src/main/java/a/Main.java");
    const plainArgs = resolveJavaCommand(plain, info).args;
    expect(plainArgs.filter((a) => SERVER_LOG_VM_ARGS.includes(a))).toEqual([]);
  });
});

describe("JUnit XML reports", () => {
  it("become tree results with failure output and source location", () => {
    const events = testReportEvents([
      { className: "a.B", name: "ok", status: "passed", durationMs: 3, message: null, output: null, stdout: null },
      {
        className: "a.B$Inner",
        name: "bad",
        status: "failed",
        durationMs: null,
        message: "expected 1",
        output: "AssertionError\n\tat org.junit.Assert.fail(Assert.java:1)\n\tat a.B$Inner.bad(B.java:42)",
        stdout: null,
      },
    ]);
    expect(events[0]).toEqual({ type: "result", path: ["a.B", "ok"], status: "passed", durationMs: 3 });
    expect(events).toContainEqual({ type: "output", path: ["a.B$Inner", "bad"], line: "expected 1", failure: true });
    expect(events).toContainEqual({
      type: "location",
      path: ["a.B$Inner", "bad"],
      location: { path: "a/B.java", line: 42, resolve: "name", className: "a.B$Inner" },
    });
  });

  it("locate Kotlin tests with spaces in their names, behind a class loader prefix", () => {
    const events = testReportEvents([
      {
        className: "a.LibraryTest",
        name: "cannot lend twice",
        status: "failed",
        durationMs: null,
        message: null,
        output: "AssertionFailedError\n\tat app//a.LibraryTest.cannot lend twice(LibraryTest.kt:43)",
        stdout: null,
      },
    ]);
    expect(events).toContainEqual({
      type: "location",
      path: ["a.LibraryTest", "cannot lend twice"],
      location: { path: "a/LibraryTest.kt", line: 43, resolve: "name", className: "a.LibraryTest" },
    });
  });
});

describe("what JUnit XML reports say a test printed", () => {
  const report = (over: Partial<TestCaseReport> & { name: string }): TestCaseReport => ({
    className: "a.B",
    status: "passed",
    durationMs: null,
    message: null,
    output: null,
    stdout: null,
    ...over,
  });
  const output = (r: TestResults, name: string) => r.get(["a.B", name].join("\u0000"))?.output;

  it("reconciles Gradle display names with their original method identities", () => {
    const r = new TestResults();
    const parser = jvmParser();
    r.apply(
      parser.feed(
        "##teamcity[testFinished name='setsTimeZone()' className='a.B' reportName='sets the time zone' duration='3']",
      ),
    );
    r.apply(
      parser.feed("##teamcity[testFailed name='bad()' className='a.B' reportName='custom failure' message='boom']"),
    );
    r.apply(
      parser.feed("##teamcity[testFinished name='bad()' className='a.B' reportName='custom failure' duration='4']"),
    );
    applyTestReports(r, [
      report({ name: "sets the time zone", stdout: "printed" }),
      report({ name: "custom failure", status: "failed", stdout: "before failure" }),
      report({ name: "xmlOnly" }),
    ]);
    expect(r.counts()).toMatchObject({ total: 3, passed: 2, failed: 1 });
    expect(output(r, "setsTimeZone")).toEqual(["printed"]);
    expect(output(r, "bad")).toEqual(["before failure", "boom"]);
    expect(r.roots[0]?.children.map((n) => n.name)).toEqual(["setsTimeZone", "bad", "xmlOnly"]);
  });

  it("uses the XML-normalized name without losing the source method path", () => {
    const r = new TestResults();
    const parser = jvmParser();
    r.apply(parser.feed("##teamcity[testFinished name='ok()' className='a.B' reportName='ok()' duration='1']"));
    r.apply(parser.feed("##teamcity[testIgnored name='later()' className='a.B' reportName='later (not yet)']"));
    r.apply(
      parser.feed("##teamcity[testFinished name='later()' className='a.B' reportName='later (not yet)' duration='0']"),
    );
    applyTestReports(r, [report({ name: "ok" }), report({ name: "later (not yet)", status: "skipped" })]);
    expect(r.counts()).toMatchObject({ total: 2, passed: 1, skipped: 1 });
    expect(r.roots[0]?.children.map((n) => n.path)).toEqual([
      ["a.B", "ok"],
      ["a.B", "later"],
    ]);
  });

  it("matches Kotlin tests named with parentheses to their own XML cases", () => {
    const r = new TestResults();
    const parser = jvmParser();
    for (const name of ["parse (empty input)", "parse (valid input)"]) {
      const own = `name='${name}()' className='a.B' reportName='${name}()'`;
      r.apply(parser.feed(`##teamcity[testStarted ${own}]`));
      if (name.includes("empty")) r.apply(parser.feed(`##teamcity[testFailed ${own} message='no' details='no']`));
      r.apply(parser.feed(`##teamcity[testFinished ${own} duration='1']`));
    }
    // The names ide-run's report parser gives Gradle's `parse (empty input)()` and `parse (valid input)()`.
    applyTestReports(r, [
      report({ name: "parse (empty input)", status: "failed", stdout: "printed by empty" }),
      report({ name: "parse (valid input)", stdout: "printed by valid" }),
    ]);
    expect(r.counts()).toMatchObject({ total: 2, passed: 1, failed: 1 });
    expect(output(r, "parse (empty input)")).toEqual(["printed by empty", "no"]);
    expect(output(r, "parse (valid input)")).toEqual(["printed by valid"]);
  });

  it("does not add display-name rows beside parameterized Gradle invocations", () => {
    const r = new TestResults();
    const parser = jvmParser();
    for (const name of ["first case", "second case"]) {
      r.apply(
        parser.feed(
          `##teamcity[testFinished name='check(String)' className='a.B' invocation='${name}' reportName='${name}' duration='1']`,
        ),
      );
    }
    applyTestReports(r, [report({ name: "first case" }), report({ name: "second case" })]);
    expect(r.counts()).toMatchObject({ total: 2, passed: 2 });
    expect(r.roots[0]?.children.map((n) => n.name)).toEqual(["check"]);
    expect(r.roots[0]?.children[0]?.children.map((n) => n.name)).toEqual(["first case", "second case"]);
  });

  it("prefers the Gradle report identity when a display name is another method's name", () => {
    const r = new TestResults();
    const parser = jvmParser();
    r.apply(parser.feed("##teamcity[testFinished name='first()' className='a.B' reportName='second' duration='1']"));
    r.apply(
      parser.feed("##teamcity[testFinished name='second()' className='a.B' reportName='second title' duration='1']"),
    );
    applyTestReports(r, [
      report({ name: "second", stdout: "first output" }),
      report({ name: "second title", stdout: "second output" }),
    ]);
    expect(r.counts()).toMatchObject({ total: 2, passed: 2 });
    expect(output(r, "first")).toEqual(["first output"]);
    expect(output(r, "second")).toEqual(["second output"]);
  });

  it("does not attach an ambiguous XML display name to the wrong Gradle method", () => {
    const r = new TestResults();
    const parser = jvmParser();
    for (const method of ["first", "second"]) {
      r.apply(
        parser.feed(`##teamcity[testFinished name='${method}()' className='a.B' reportName='same title' duration='1']`),
      );
    }
    applyTestReports(r, [
      report({ name: "same title", stdout: "first output" }),
      report({ name: "same title", stdout: "second output" }),
    ]);
    expect(r.counts()).toMatchObject({ total: 2, passed: 2 });
    expect(r.roots[0]?.children.map((n) => n.name)).toEqual(["first", "second"]);
    expect(output(r, "first")).toEqual([]);
    expect(output(r, "second")).toEqual([]);
  });

  it("is shown for passed tests, and before a failure", () => {
    const r = new TestResults();
    applyTestReports(r, [
      report({ name: "ok", stdout: "setUp\nok says hi" }),
      report({
        name: "bad",
        status: "failed",
        message: "boom",
        output: "Error: boom\n\tat a.B.bad(B.java:3)",
        stdout: "bad says hi",
      }),
    ]);
    expect(output(r, "ok")).toEqual(["setUp", "ok says hi"]);
    expect(output(r, "bad")).toEqual(["bad says hi", "boom", "Error: boom", "\tat a.B.bad(B.java:3)"]);
  });

  it("goes before the failure Surefire's console reported, once", () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["a.B", "bad"], status: "failed" },
      { type: "output", path: ["a.B", "bad"], line: "Error: boom" },
    ]);
    const reports = [report({ name: "bad", status: "failed", output: "Error: boom", stdout: "bad says hi" })];
    applyTestReports(r, reports);
    expect(output(r, "bad")).toEqual(["bad says hi", "Error: boom"]);
    applyTestReports(r, reports);
    expect(output(r, "bad")).toEqual(["bad says hi", "Error: boom"]);
  });

  it("keeps the start and the end of long printed output, and the whole failure", () => {
    const r = new TestResults();
    const stdout = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
    const trace = ["AssertionError: no", ...Array.from({ length: 250 }, (_, i) => `\tat a.B.f${i}(B.java:${i + 1})`)];
    applyTestReports(r, [
      report({ name: "bad", status: "failed", message: "no", output: trace.join("\n"), stdout: stdout.join("\n") }),
    ]);
    const lines = output(r, "bad")!;
    expect(lines.slice(0, 2)).toEqual(["line 0", "line 1"]);
    expect(lines.find((l) => l.startsWith("… "))).toMatch(/^… [\d,]+ lines not shown …$/);
    expect(lines.slice(-trace.length - 2)).toEqual(["line 999", "no", ...trace]);
  });

  it("is not repeated for a test whose long output the Gradle init script reported", () => {
    const r = new TestResults();
    const path = ["a.B", "ok"];
    const printed = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
    r.apply([
      ...printed.map((line) => ({ type: "output" as const, path, line })),
      { type: "result", path, status: "passed" },
    ]);
    const shown = [...output(r, "ok")!];
    applyTestReports(r, [report({ name: "ok", stdout: printed.join("\n") })]);
    expect(output(r, "ok")).toEqual(shown);
  });

  it("is not repeated for tests the Gradle init script reported with their output", () => {
    const r = new TestResults();
    r.apply([
      { type: "output", path: ["a.B", "ok"], line: "ok says hi" },
      { type: "result", path: ["a.B", "ok"], status: "passed" },
    ]);
    applyTestReports(r, [report({ name: "ok", stdout: "ok says hi" })]);
    expect(output(r, "ok")).toEqual(["ok says hi"]);
  });
});

describe("temporary configurations", () => {
  beforeEach(() => {
    localStorage.clear();
    useProject.setState({ project: { root: "/p" } } as never);
    useRun.setState({
      configs: [cfg({ id: "maven:spring-boot:run", kind: "maven" })],
      temporary: [],
      selectedId: null,
      sessions: [],
    });
  });

  it("are added, selected, capped and persisted", () => {
    const apps = Array.from({ length: MAX_TEMPORARY + 2 }, (_, i) =>
      applicationConfig({ className: `a.App${i}` }, "src/main/java/a/App.java"),
    );
    for (const a of apps) adoptTemporary(a);
    const s = useRun.getState();
    expect(s.temporary).toHaveLength(MAX_TEMPORARY);
    expect(s.temporary).not.toContain(apps[0]!.id);
    expect(s.selectedId).toBe(apps[apps.length - 1]!.id);
    expect(s.configs.filter((c) => c.kind === "application")).toHaveLength(MAX_TEMPORARY);
    expect(JSON.parse(localStorage.getItem("openidea.run.temporary.v2:/p")!)).toHaveLength(MAX_TEMPORARY);
    // Reusing an existing temporary moves it last instead of duplicating it.
    adoptTemporary(apps[3]!);
    expect(useRun.getState().temporary.at(-1)).toBe(apps[3]!.id);
    expect(useRun.getState().configs.filter((c) => c.id === apps[3]!.id)).toHaveLength(1);
  });

  it("reuse a saved configuration with the same id", () => {
    const saved = cfg({ id: "application:a.Main", kind: "application", name: "Mine", detected: false });
    useRun.setState({ configs: [saved] });
    const used = adoptTemporary(applicationConfig({ className: "a.Main" }, "src/main/java/a/Main.java"));
    expect(used.name).toBe("Mine");
    expect(useRun.getState().temporary).toEqual([]);
  });

  it("leave the selected configuration alone when the run asks not to select (Maven / Gradle tool windows)", () => {
    useRun.setState({ selectedId: "maven:spring-boot:run" });
    const goal = cfg({ id: "maven:clean", kind: "maven", command: "./mvnw", args: ["clean"], cwd: "/p" });
    adoptTemporary(goal, false);
    expect(useRun.getState().selectedId).toBe("maven:spring-boot:run");
    expect(useRun.getState().temporary).toEqual([goal.id]);
    // The default still selects: editor-context runs rely on it.
    const app = adoptTemporary(applicationConfig({ className: "a.Main" }, "src/main/java/a/Main.java"));
    expect(useRun.getState().selectedId).toBe(app.id);
  });

  it("reuse a configuration of the same main class and module, whatever its id", () => {
    const own = (module: string) =>
      cfg({
        id: `user:${module}`,
        kind: "spring-boot",
        name: `Mine ${module}`,
        args: ["-Xmx1g", "-cp", "${classpath}", "a.Main"],
        module,
        detected: false,
      });
    useRun.setState({ configs: [own("other"), own("app")] });
    expect(adoptTemporary(applicationConfig({ className: "a.Main" }, "app/src/main/java/a/Main.java")).name).toBe(
      "Mine app",
    );
    expect(useRun.getState().temporary).toEqual([]);
    const fresh = adoptTemporary(applicationConfig({ className: "a.Other" }, "app/src/main/java/a/Other.java"));
    expect(useRun.getState().temporary).toEqual([fresh.id]);
  });

  it("offer Save in the chooser while selected", async () => {
    const app = adoptTemporary(applicationConfig({ className: "a.Main" }, "src/main/java/a/Main.java"));
    const { configs, temporary } = useRun.getState();
    const rows = buildRows(configs, "", app, temporary);
    expect(rows[0]).toMatchObject({ type: "save", config: { id: app.id } });
    expect(buildRows(configs, "x", app, temporary)[0]?.type).not.toBe("save");
    // Not a desktop app in tests: saving fails at the IPC layer but the config stops being temporary.
    await saveTemporary(app.id).catch(() => undefined);
    expect(useRun.getState().temporary).toEqual([]);
  });

  it("reuse the detected configuration of the same Maven goal instead of adding a temporary one", () => {
    const detected = cfg({ id: "maven:package", kind: "maven", name: "mvn package", args: ["package"] });
    useRun.setState({ configs: [detected] });
    const goal = cfg({
      id: "maven:goal:pom.xml:package",
      kind: "maven",
      name: "demo [package]",
      args: ["package"],
      detected: false,
    });
    expect(adoptTemporary(goal)).toBe(detected);
    expect(useRun.getState().temporary).toEqual([]);
    expect(useRun.getState().selectedId).toBe(detected.id);
  });

  it("reuse a Maven goal configuration with the same command line, but not across goals, flags, builds or tools", () => {
    const detected = cfg({ id: "maven:package", kind: "maven", name: "mvn package", args: ["package"] });
    useRun.setState({ configs: [detected] });
    const goal = (over: Partial<RunConfig>): RunConfig =>
      cfg({ id: "maven:goal:pom.xml:package", kind: "maven", args: ["package"], detected: false, ...over });
    expect(adoptTemporary(goal({}))).toBe(detected);
    expect(
      adoptTemporary(goal({ id: "maven:goal:pom.xml:package.skipTests", args: ["package", "-DskipTests"] })).id,
    ).toBe("maven:goal:pom.xml:package.skipTests");
    expect(adoptTemporary(goal({ id: "maven:goal:pom.xml:clean", args: ["clean"] })).id).toBe(
      "maven:goal:pom.xml:clean",
    );
    expect(adoptTemporary(goal({ id: "maven:goal:core/pom.xml:package", args: ["package"], cwd: "core" })).id).toBe(
      "maven:goal:core/pom.xml:package",
    );
    expect(adoptTemporary(goal({ id: "gradle:task:...:package", kind: "gradle", command: "gradle" })).id).toBe(
      "gradle:task:...:package",
    );
    const { configs, temporary } = useRun.getState();
    expect(temporary).toHaveLength(4);
    expect(configs.filter((c) => !temporary.includes(c.id))).toEqual([detected]);
  });

  it("reuse the detected configuration of the same Gradle tasks", () => {
    const detected = cfg({ id: "gradle:test", kind: "gradle", name: "gradle test", args: ["test"], isTest: true });
    useRun.setState({ configs: [detected] });
    const task = cfg({ id: "gradle:task:...:test", kind: "gradle", args: ["test"], detected: false });
    expect(adoptTemporary(task)).toBe(detected);
    expect(useRun.getState().temporary).toEqual([]);
  });
});

describe("jvmMainCandidates", () => {
  const names = (src: string) => jvmMainCandidates(src, "a/B.java").map((c) => c.className);

  it("finds the class from the report, at its name", () => {
    const src = "package demo;\n\n@SpringBootApplication\npublic class AiChatApplication extends AtomStarter {}\n";
    expect(jvmMainCandidates(src, "a/B.java")).toEqual([
      { line: 3, col: 13, className: "demo.AiChatApplication", base: "AtomStarter", spring: true },
    ]);
  });

  it.each([
    ["static nested class", "class A { static class B extends Base {} }", ["A$B"]],
    ["inner (non-static) class", "class A { class B extends Base {} }", []],
    ["abstract class", "abstract class A extends Base {}", ["A"]],
    ["own main", "class A extends Base { public static void main(String[] a) {} }", []],
    ["implements only", "class A implements Runnable {}", []],
    ["interface extends", "interface A extends Base {}", []],
    ["enum and record", "enum E implements I {}\nrecord R() implements I {}", []],
    ["multi-line generic header", "class A<T extends Number>\n  extends Base<T>\n{}", ["A"]],
    ["type bound only", "class A<T extends Number> {}", []],
    ["extends in comment and string", '// class A extends B\nclass C { String s = "class D extends E {"; }', []],
  ])("%s", (_, src, expected) => expect(names(src)).toEqual(expected));

  it("accepts java.lang.String[] and flags instance main", () => {
    const [fq] = scanJvmTargets("class A { public static void main(java.lang.String[] a) {} }", "A.java", false);
    expect(fq).toMatchObject({ kind: "main", className: "A" });
    const [inst] = scanJvmTargets("class A { void main() {} }", "A.java", false);
    expect(inst).toMatchObject({ kind: "main", instance: true });
    expect(fq?.instance).toBeUndefined();
  });
});
