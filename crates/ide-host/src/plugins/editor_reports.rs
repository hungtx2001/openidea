//! What each window reports of its editors (`plugin_set_open_editors`,
//! `plugin_set_active_file`): the plugin API's `open_editors` is per window, while
//! windows sharing a project share its documents.

use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Default)]
pub struct EditorReports {
    clients: Mutex<BTreeMap<String, ClientEditors>>,
}

/// The editors one window reported: their paths and the focused one.
#[derive(Clone, Default)]
pub struct ClientEditors {
    pub open: Vec<PathBuf>,
    pub focused: Option<PathBuf>,
}

impl EditorReports {
    /// Replaces the open editors of `client`.
    pub fn set_open(&self, client: &str, paths: Vec<PathBuf>) {
        let mut clients = self.clients.lock();
        let entry = clients.entry(client.to_owned()).or_default();
        entry.open = paths;
        if entry.focused.as_ref().is_some_and(|p| !entry.open.contains(p)) {
            entry.focused = None;
        }
    }

    /// Sets the focused editor of `client`; a focused file counts as open.
    pub fn set_focused(&self, client: &str, path: Option<PathBuf>) {
        let mut clients = self.clients.lock();
        let entry = clients.entry(client.to_owned()).or_default();
        if let Some(path) = &path
            && !entry.open.contains(path)
        {
            entry.open.push(path.clone());
        }
        entry.focused = path;
    }

    /// The editors `client` reported, and the focused one.
    pub fn get(&self, client: &str) -> ClientEditors {
        self.clients.lock().get(client).cloned().unwrap_or_default()
    }

    pub fn forget(&self, client: &str) {
        self.clients.lock().remove(client);
    }
}
