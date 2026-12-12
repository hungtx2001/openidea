import { describe, expect, it } from "vitest";
import { isClassFile } from "./classFiles";
import { isVirtualUri } from "./virtualDocs";

describe("compiled class routing", () => {
  it.each([
    "/p/target/classes/p/C.class",
    "/p/build/classes/java/main/p/C$1.class",
    "C:\\p\\out\\C.class",
    "file:///p/out/C.class",
  ])("treats compiled output as a class file: %s", (path) => {
    expect(isClassFile(path)).toBe(true);
  });
  it.each([
    "jdt://contents/a.jar/p/C.class?=p/a.jar%3Cp%28C.class",
    "jdt://contents/a.jar/p/C.java?=p/a.jar%3Cp%28C.class",
    "/p/src/main/java/p/C.java",
  ])("leaves source and JDT documents to the editor: %s", (path) => {
    expect(isClassFile(path)).toBe(false);
  });
  it("treats disk class URIs as read-only server documents", () => {
    expect(isVirtualUri("file:///p/out/C.class")).toBe(true);
    expect(isVirtualUri("file:///p/src/C.java")).toBe(false);
    expect(isClassFile("/m2/a.jar!/p/C.class")).toBe(true);
  });
});
