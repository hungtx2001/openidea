import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useEditorRegistry } from "@/editor/api";
import { useProject } from "@/platform/project";
import { ServerStatus } from "./ServerStatus";
import { useServers, type ServerEntry } from "./servers";
import { useToolUpdates } from "@/workbench/contributions";

const documentServers = vi.hoisted(() => vi.fn(async (_doc: number) => ({ status: "ok", data: [1] })));
vi.mock("@/platform/ipc", async (original) => {
  const ipc = await original<typeof import("@/platform/ipc")>();
  return { ...ipc, isTauri: () => true, commands: { ...ipc.commands, lspDocumentServers: documentServers } };
});

const server = (status: ServerEntry["status"], message: string | null): ServerEntry =>
  ({ id: 1, name: "jdtls", status, message, languages: ["Java"], root: null }) as unknown as ServerEntry;

afterEach(() => {
  useServers.setState({ servers: new Map() });
  useToolUpdates.setState({ latest: {} });
  useEditorRegistry.setState({ active: null });
  useProject.setState({ project: null });
});

describe("Language server status popup", () => {
  it("puts attached servers first and keeps the status widget compact across editor switches", async () => {
    useProject.setState({ project: { root: "/work" } as never });
    const file = (doc: number, path: string) => ({ ctx: { doc, path, language: "java" } }) as never;
    useEditorRegistry.setState({ active: file(10, "/work/First.java") });
    useServers.setState({
      servers: new Map([
        [1 as never, server("ready", null)],
        [2 as never, { ...server("crashed", null), id: 2 as never, name: "java-analyzer" }],
      ]),
    });
    documentServers.mockImplementation(async (doc) => ({ status: "ok", data: [doc === 10 ? 1 : 2] }));
    render(<ServerStatus />);

    const button = await screen.findByRole("button", { name: "Language servers: jdtls" });
    expect(button).toHaveTextContent(/^$/);
    fireEvent.click(button);
    expect(within(screen.getByRole("region", { name: "Running on Current File" })).getByText("jdtls")).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Running on Other Files" })).getByText("java-analyzer"),
    ).toBeVisible();

    act(() => useEditorRegistry.setState({ active: file(11, "/work/Second.java") }));
    expect(await screen.findByRole("button", { name: "Language servers: java-analyzer" })).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Running on Current File" })).getByText("java-analyzer"),
    ).toBeVisible();

    act(() => useEditorRegistry.setState({ active: null }));
    expect(screen.getByRole("button", { name: "Language servers" })).toHaveTextContent(/^$/);
    expect(
      within(screen.getByRole("region", { name: "Running on Current File" })).getByText("No language servers"),
    ).toBeVisible();
  });

  it("shows one file icon with the status dot when several servers serve the file (#8234)", async () => {
    useProject.setState({ project: { root: "/work" } as never });
    useEditorRegistry.setState({ active: { ctx: { doc: 10, path: "/work/main.py", language: "python" } } as never });
    useServers.setState({
      servers: new Map(
        (["pyright", "ruff", "ty"] as const).map((name, i) => [
          (i + 1) as never,
          { ...server("ready", null), id: (i + 1) as never, name, languages: ["Python"] },
        ]),
      ),
    });
    documentServers.mockImplementation(async () => ({ status: "ok", data: [1, 2, 3] }));
    render(<ServerStatus />);

    const button = await screen.findByRole("button", { name: "Language servers: pyright +2" });
    const icons = button.querySelectorAll("svg");
    expect(icons).toHaveLength(1);
    expect(icons[0]!.parentElement?.lastElementChild?.className).toMatch(/indicator/);
    expect(button).toHaveTextContent(/^$/);
  });

  it("keeps Restart for other failures", () => {
    useServers.setState({ servers: new Map([[1 as never, server("crashed", "exit code 1")]]) });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    expect(screen.queryByRole("button", { name: /Download JDK/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Restart jdtls" })).toBeInTheDocument();
  });

  it("checks again for a missing server installed outside the IDE", () => {
    useServers.setState({ servers: new Map([[1 as never, server("missing", "brew install marksman")]]) });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    expect(screen.getByRole("button", { name: "Check for jdtls again" })).toBeEnabled();
  });

  it("restarts a server that is still starting (an import can take minutes)", () => {
    useServers.setState({ servers: new Map([[1 as never, server("starting", null)]]) });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    expect(screen.getByRole("button", { name: "Restart jdtls" })).toBeEnabled();
  });

  it("offers Stop only for a server that is up or starting", () => {
    for (const [status, stoppable] of [
      ["ready", true],
      ["busy", true],
      ["starting", true],
      ["stopped", false],
      ["crashed", false],
      ["missing", false],
    ] as const) {
      useServers.setState({ servers: new Map([[1 as never, server(status, null)]]) });
      const { unmount } = render(<ServerStatus />);
      fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
      expect(!!screen.queryByRole("button", { name: "Stop jdtls" }), status).toBe(stoppable);
      unmount();
    }
  });
});
