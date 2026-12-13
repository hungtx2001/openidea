import { expect, it } from "vitest";
import { windowsPtyOptions } from "./windowsPty";
import { usePlatform } from "@/platform/platformInfo";

it("uses the desktop build for a local PTY", () => {
  usePlatform.setState({ os: "windows", windowsBuildNumber: 22631 });
  expect(windowsPtyOptions()).toEqual({
    windowsPty: { backend: "conpty", buildNumber: 22631 },
    reflowCursorLine: true,
  });
});
