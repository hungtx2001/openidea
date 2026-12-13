import { describe, expect, it } from "vitest";

import { parentPath } from "./inputDialogs";

describe("parentPath", () => {
  it("handles Unix and Windows paths and roots", () => {
    expect(parentPath("/srv/app")).toBe("/srv");
    expect(parentPath("/srv")).toBe("/");
    expect(parentPath("/")).toBeNull();
    expect(parentPath("C:\\Users\\me")).toBe("C:\\Users");
    expect(parentPath("C:/Users\\me")).toBe("C:/Users");
    expect(parentPath("C:\\Users")).toBe("C:\\");
    expect(parentPath("C:\\")).toBeNull();
    expect(parentPath("/srv/app/")).toBe("/srv");
    expect(parentPath("/srv/app/file\\name")).toBe("/srv/app");
  });
});
