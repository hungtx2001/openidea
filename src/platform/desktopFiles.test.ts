import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readDesktopText, writeDesktopText } from "./desktopFiles";
import { setInvokeRoute } from "./tauriCore";

const invoke = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  setInvokeRoute(null);
});

afterEach(() => {
  setInvokeRoute(null);
  vi.unstubAllGlobals();
});

it("reads a desktop file through the desktop process", async () => {
  const path = "C:\\Users\\me\\settings.xml";
  invoke.mockResolvedValueOnce("<settings />");
  await expect(readDesktopText(path)).resolves.toBe("<settings />");
  expect(invoke.mock.calls[0]?.slice(0, 2)).toEqual(["fs_read_text", { path }]);
});

it("replaces an existing desktop file instead of failing exclusive create", async () => {
  const path = "C:\\Users\\me\\diagram.png";
  let exists = true;
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "fs_delete") {
      exists = false;
      return null;
    }
    if (cmd === "fs_create_file_bytes") {
      if (exists) throw { kind: "alreadyExists", message: "exists" };
      exists = true;
    }
    return null;
  });
  await expect(writeDesktopText(path, "é")).resolves.toBeUndefined();
  expect(invoke.mock.calls.map((args) => args[0])).toEqual(["fs_delete", "fs_create_file_bytes"]);
});
