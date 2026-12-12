use super::Channel;
use crate::Host;
use ide_command::command;
use ide_core::{IdeResult, IpcBytes, TerminalId};
use ide_terminal::{TerminalAttach, TerminalInfo, TerminalOptions, TerminalSessionInfo};

mod images;

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

#[command(trust = always)]
pub async fn term_store_image(host: &Host, id: TerminalId, data: IpcBytes, mime: String) -> IdeResult<String> {
    if data.len() > MAX_IMAGE_BYTES {
        return Err(ide_core::IdeError::invalid("image is too large to paste (limit 20 MB)"));
    }
    if !host.terminals.contains(id) {
        return Err(ide_core::IdeError::invalid("terminal session not found"));
    }
    let data_dir = host.data_dir.clone();
    host.blocking(move || images::store(&data_dir, &data, &mime)).await
}

/// Async to stay off the main thread: forking the IDE (its whole address space)
/// to start the shell takes tens of milliseconds, a frozen UI if run there.
#[command(trust = always)]
pub async fn term_spawn(
    host: &Host,
    window: &str,
    mut options: TerminalOptions,
    on_output: Channel<String>,
) -> IdeResult<TerminalInfo> {
    apply_output_rate(host, window);
    if !host.project(window).is_ok_and(|p| p.is_trusted()) {
        // Project terminal settings can otherwise start a command as soon as a tab restores.
        let global = host.global_settings.effective().terminal;
        options.shell = None;
        options.args.clear();
        options.env = global.env;
    }
    let (shell, args) = ide_terminal::resolve_shell(options.shell.as_deref(), &options.args);
    options.shell = Some(shell.clone());
    options.args = args;
    // Python › "Activate virtualenv": typed into the same shell the PTY starts.
    let activation = host
        .project(window)
        .ok()
        .filter(|p| p.is_trusted())
        .and_then(|p| ide_sdk::apply::terminal_activation(&p.root, &p.settings.effective(), &shell));
    let info = host.terminals.spawn(
        options,
        (host.terminal_key(window), host.owner_window(window).to_owned()),
        host.window_sink(window),
        Box::new(move |chunk| {
            let _ = on_output.send(chunk);
        }),
        None,
    )?;
    if let Some(line) = activation {
        let _ = host.terminals.write(info.id, &format!(" {line}\r"));
    }
    announce_terminal(host, window, &info);
    Ok(info)
}

/// Tells the project's other windows about a terminal `window` opened, so they show it too.
fn announce_terminal(host: &Host, window: &str, info: &TerminalInfo) {
    if let Ok(project) = host.project(window) {
        project.views.emit_except(
            host.owner_window(window),
            ide_core::IdeEvent::TerminalOpened { terminal: info.id, title: info.title.clone() },
        );
    }
}

/// Settings › Tools › Terminal › Max FPS also paces the terminal and Run console output
/// pumps (#5897): applied from the window's effective settings when a session starts and
/// when the setting changes. The rate is process-wide; the last window to apply it wins.
pub(crate) fn apply_output_rate(host: &Host, window: &str) {
    let terminal = match host.project(window) {
        Ok(project) => project.settings.effective().terminal,
        Err(_) => host.global_settings.effective().terminal,
    };
    ide_core::output_rate::set_max_fps(&terminal.max_fps);
}

#[command(trust = always)]
pub fn term_write(host: &Host, id: TerminalId, data: String) -> IdeResult<()> {
    host.terminals.write(id, &data)
}

#[command(trust = always)]
pub fn term_resize(host: &Host, id: TerminalId, cols: u16, rows: u16) -> IdeResult<()> {
    host.terminals.resize(id, cols, rows)
}

#[command(trust = always)]
pub fn term_kill(host: &Host, id: TerminalId) -> IdeResult<()> {
    host.terminals.kill(id)
}

/// This window stops showing terminal `id` because it leaves the project: the terminal ends
/// unless the project stays open in another window, which can still show it. The window may
/// already show another project (or none) when it says so.
#[command(trust = always)]
pub fn term_release(host: &Host, window: &str, id: TerminalId) -> IdeResult<()> {
    let owner = host.owner_window(window);
    let shared = host.terminals.key_of(id).is_some_and(|key| {
        host.projects().iter().any(|p| p.views.key() == key && p.views.windows().iter().any(|w| w != owner))
    });
    if shared {
        host.terminals.drop_viewer_of(id, owner);
        Ok(())
    } else {
        host.terminals.kill(id)
    }
}

/// Live terminal sessions of this window's project (all its windows'), for reattaching after a
/// reconnect and for showing those another window opened.
#[command(trust = always)]
pub async fn term_list(host: &Host, window: &str) -> Vec<TerminalSessionInfo> {
    host.terminals.list_key(&host.terminal_key(window), host.owner_window(window))
}

/// Reattaches to an existing terminal session `id`, returning its buffered output
/// and streaming subsequent chunks to `on_output`.
#[command(trust = always)]
pub async fn term_attach(
    host: &Host,
    window: &str,
    id: TerminalId,
    cols: u16,
    rows: u16,
    on_output: Channel<String>,
) -> IdeResult<TerminalAttach> {
    host.terminals.reattach(
        id,
        &host.terminal_key(window),
        host.owner_window(window),
        cols,
        rows,
        host.window_sink(window),
        Box::new(move |chunk| {
            let _ = on_output.send(chunk);
        }),
    )
}

/// Whether the session is running a command (closing its tab asks first). A
/// `tcgetpgrp` or one process snapshot: async only to stay off the main thread.
#[command(trust = always)]
pub async fn term_is_busy(host: &Host, id: TerminalId) -> IdeResult<bool> {
    host.terminals.is_busy(id)
}

/// Shell used when Settings › Terminal › Shell path is empty.
#[command(trust = always)]
pub fn term_default_shell() -> String {
    ide_terminal::default_shell_path()
}

/// Installed shells for the Terminal's "New Predefined Session" menu.
#[command(trust = always)]
pub fn term_available_shells() -> Vec<String> {
    ide_terminal::available_shells()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use ide_core::error::ErrorKind;

    #[tokio::test]
    async fn image_size_limit_is_checked_before_storage() {
        let root = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(root.path()));
        let id = TerminalId::next();
        let error =
            term_store_image(&host, id, vec![0; MAX_IMAGE_BYTES + 1].into(), "image/png".into()).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::InvalidInput);
        assert_eq!(error.message, "image is too large to paste (limit 20 MB)");
        let error = term_store_image(&host, id, vec![0; MAX_IMAGE_BYTES].into(), "image/png".into()).await.unwrap_err();
        assert_eq!(error.message, "terminal session not found");
        assert!(!host.data_dir.join("terminal-images").exists());
    }
}

ide_command::domain!(
    term:
    term_attach,
    term_available_shells,
    term_default_shell,
    term_is_busy,
    term_kill,
    term_list,
    term_release,
    term_resize,
    term_spawn,
    term_store_image,
    term_write,
);
