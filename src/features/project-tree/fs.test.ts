import { afterEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import { tauriFs } from "./fs";

afterEach(() => vi.restoreAllMocks());

describe("project file import", () => {
  it("copies into the project", async () => {
    const copy = vi.spyOn(commands, "fsCopy").mockResolvedValue({ status: "ok", data: null });
    await tauriFs.importLocal("/client/a", "/project/a");
    expect(copy).toHaveBeenCalledWith("/client/a", "/project/a");
  });
});
