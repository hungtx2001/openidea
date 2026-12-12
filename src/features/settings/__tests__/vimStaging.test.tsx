import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_VIM_SETTINGS, useVimSettings, VIM_SETTINGS_KEY } from "@/features/vim/settings";
import { activateSettingsPages as activateVimSettings } from "@/features/vim/settingsPages";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { SettingsDialog } from "../dialog/SettingsDialog";
import { DEFAULT_SETTINGS } from "../model/schema";
import { closeSettings, openSettings } from "../model/staging";

const dialog = () => within(screen.getByRole("dialog", { name: "Settings" }));
const button = (name: string) => dialog().getByRole("button", { name });

describe("Vim preferences in Settings", () => {
  const previousProject = useProject.getState();
  let dispose: (() => void)[];

  beforeEach(() => {
    localStorage.clear();
    useVimSettings.setState(DEFAULT_VIM_SETTINGS, true);
    useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
    dispose = [activateVimSettings()];
    render(<SettingsDialog />);
  });

  afterEach(() => {
    cleanup();
    closeSettings();
    dispose.forEach((off) => off());
    useProject.setState(previousProject);
  });

  it("discards uncommitted Vim changes on Cancel and saves on Apply", async () => {
    const initial = useVimSettings.getState().enabled;
    const open = async () => {
      act(() => openSettings("editor.vim"));
      return dialog().findByRole<HTMLInputElement>("checkbox", { name: "Enable Vim emulation" });
    };

    fireEvent.click(await open());
    expect(button("Apply")).toBeEnabled();
    expect(useVimSettings.getState().enabled).toBe(initial);
    expect(localStorage.getItem(VIM_SETTINGS_KEY)).toBeNull();
    fireEvent.click(button("Cancel"));

    const reopened = await open();
    expect(reopened.checked).toBe(initial);
    fireEvent.click(reopened);
    await act(async () => void fireEvent.click(button("Apply")));
    expect(useVimSettings.getState().enabled).toBe(!initial);
    expect(JSON.parse(localStorage.getItem(VIM_SETTINGS_KEY)!)).toMatchObject({ enabled: !initial });
    expect(button("Apply")).toBeDisabled();

    fireEvent.click(reopened);
    fireEvent.click(button("Cancel"));
    expect((await open()).checked).toBe(!initial);
  });

  it("stages Vim conflict handlers and lets their reset clear the pending change", async () => {
    act(() => openSettings("editor.vim"));
    fireEvent.click(await dialog().findByRole("button", { name: "Handler for Escape" }));
    fireEvent.click(screen.getByRole("option", { name: "Vim" }));
    expect(button("Apply")).toBeEnabled();
    expect(useVimSettings.getState().handlers).toEqual({});
    fireEvent.click(button("Reset to Defaults"));
    expect(button("Apply")).toBeDisabled();
    expect(localStorage.getItem(VIM_SETTINGS_KEY)).toBeNull();
  });
});
