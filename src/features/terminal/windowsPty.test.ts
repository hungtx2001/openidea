import { expect, it } from "vitest";
import { windowsPtyOptions } from "./windowsPty";
import { usePlatform } from "@/platform/platformInfo";

it("uses the desktop build for a local PTY", () => {
  usePlatform.setState({ os: "windows", windowsBuildNumber: 22631 });
  expect(windowsPtyOptions()).toEqual({ reflowCursorLine: true });
});
