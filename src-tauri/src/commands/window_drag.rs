//! Native window drags started from the web UI: the window from its title bar.

use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult};
use tauri::WebviewWindow;

/// Starts dragging `window` while the primary mouse button is still down; returns whether a drag began.
///
/// macOS WebKit can deliver a tap's `mousedown` after the button is already up. AppKit would then run
/// its drag loop with no release left to end it, and the window follows the pointer until the next click.
///
/// On Windows, `start_dragging` posts `WM_NCLBUTTONDOWN`/`HTCAPTION`. If the button is already up
/// (a short click that only activated a background window, after an async invoke), Win32's move loop
/// follows the pointer until the next click (#7142).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_start_drag(window: WebviewWindow) -> IdeResult<bool> {
    #[cfg(target_os = "macos")]
    if objc2_app_kit::NSEvent::pressedMouseButtons() & 1 == 0 {
        return Ok(false);
    }
    #[cfg(windows)]
    if !primary_mouse_button_down() {
        return Ok(false);
    }
    window.start_dragging().map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(true)
}

#[cfg(windows)]
fn primary_button_vk(swapped: bool) -> u16 {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_LBUTTON, VK_RBUTTON};
    if swapped { VK_RBUTTON } else { VK_LBUTTON }
}

#[cfg(windows)]
fn primary_mouse_button_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON};
    // GetAsyncKeyState reads physical buttons; map logical primary when left-handed swap is active.
    let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) != 0 };
    let vk = primary_button_vk(swapped);
    // High-order bit is set while the button is down.
    unsafe { GetAsyncKeyState(i32::from(vk)) as u16 & 0x8000 != 0 }
}

ide_command::desktop_domain!(window_start_drag);

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn primary_button_vk_respects_swapped_setting() {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_LBUTTON, VK_RBUTTON};
        assert_eq!(primary_button_vk(false), VK_LBUTTON);
        assert_eq!(primary_button_vk(true), VK_RBUTTON);
    }
}
