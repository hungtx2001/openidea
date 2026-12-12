//! The settings folders of the JetBrains IDEs (and Android Studio) installed for this user,
//! listed for Import Settings.

use ide_core::IpcPath;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The settings folder of a JetBrains IDE (or Android Studio) of this user.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InstalledIdeSettings {
    /// The IDE and its version: `IntelliJ IDEA 2025.2`.
    pub ide: String,
    /// What Import Settings reads.
    pub path: IpcPath,
}

/// The settings folders of the JetBrains IDEs of this user, most recently used first.
pub fn installed_ide_settings() -> Vec<InstalledIdeSettings> {
    settings_folders(&local_ide_dirs())
}

fn local_ide_dirs() -> Vec<IdeDir> {
    let Some(home) = dirs::home_dir() else { return Vec::new() };
    let layout = if cfg!(target_os = "macos") {
        Layout::Mac
    } else if cfg!(windows) {
        Layout::Windows
    } else {
        Layout::Xdg
    };
    ide_dirs(layout, &home, |key| std::env::var_os(key))
}

fn settings_folders(ides: &[IdeDir]) -> Vec<InstalledIdeSettings> {
    let mut used: Vec<_> =
        ides.iter().filter_map(|ide| settings_modified(&ide.config).map(|time| (ide, time))).collect();
    used.sort_by(|(a, at), (b, bt)| {
        bt.cmp(at).then_with(|| a.label.cmp(&b.label)).then_with(|| a.config.cmp(&b.config))
    });
    used.into_iter()
        .map(|(ide, _)| InstalledIdeSettings { ide: ide.label.clone(), path: ide.config.clone().into() })
        .collect()
}

fn settings_modified(config: &Path) -> Option<std::time::SystemTime> {
    let options = config.join("options");
    // Match the folder reader: never count links or walk below the settings directories.
    if !config.symlink_metadata().ok()?.is_dir() || !options.symlink_metadata().ok()?.is_dir() {
        return None;
    }
    let mut modified = None;
    let mut customised = false;
    for entry in std::fs::read_dir(&options).ok()?.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|t| t.is_file())
            || !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("xml"))
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        modified = modified.max(meta.modified().ok());
        // Startup bookkeeping can exist before the user has changed any settings.
        let name = entry.file_name();
        customised |= meta.len() > 0
            && !matches!(
                name.to_str(),
                Some(
                    "other.xml"
                        | "nonRoamable.xml"
                        | "early-access-registry.xml"
                        | "applicationInfo.xml"
                        | "updates.xml"
                        | "usage.statistics.xml"
                )
            );
    }
    customised |= ["keymaps", "codestyles", "colors", "templates", "inspection"].iter().any(|sub| {
        let dir = config.join(sub);
        dir.symlink_metadata().is_ok_and(|m| m.is_dir())
            && std::fs::read_dir(dir).into_iter().flatten().flatten().any(|entry| {
                entry.file_type().is_ok_and(|t| t.is_file())
                    && entry.metadata().is_ok_and(|m| m.len() > 0)
                    && entry
                        .path()
                        .extension()
                        .is_some_and(|e| e.eq_ignore_ascii_case("xml") || e.eq_ignore_ascii_case("icls"))
            })
    });
    customised.then(|| modified.or_else(|| options.metadata().ok()?.modified().ok()).unwrap_or(std::time::UNIX_EPOCH))
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Layout {
    Mac,
    Windows,
    Xdg,
}

#[derive(Debug, PartialEq)]
struct IdeDir {
    label: String,
    product: String,
    version: (u32, u32),
    config: PathBuf,
}

/// The settings folders of JetBrains IDEs and Android Studio (2020.1 and later), newest version first.
fn ide_dirs(layout: Layout, home: &Path, env: impl Fn(&str) -> Option<OsString>) -> Vec<IdeDir> {
    let var = |key: &str| env(key).filter(|v| !v.is_empty()).map(PathBuf::from);
    let config_root = match layout {
        Layout::Mac => home.join("Library").join("Application Support"),
        Layout::Windows => var("APPDATA").unwrap_or_else(|| home.join("AppData").join("Roaming")),
        Layout::Xdg => var("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config")),
    };
    let mut out = Vec::new();
    for vendor in ["JetBrains", "Google"] {
        for entry in std::fs::read_dir(config_root.join(vendor)).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some((product, version, shown)) = product_dir(&name) else { continue };
            let config = entry.path();
            if !config.is_dir() {
                continue;
            }
            out.push(IdeDir {
                label: format!("{} {shown}", product_label(product)),
                product: product.to_owned(),
                version,
                config,
            });
        }
    }
    out.sort_by(|a, b| b.version.cmp(&a.version).then_with(|| a.label.cmp(&b.label)));
    out
}

/// `IntelliJIdea2025.2` → (`IntelliJIdea`, (2025, 2), `2025.2`).
fn product_dir(name: &str) -> Option<(&str, (u32, u32), &str)> {
    let at = name.find(|c: char| c.is_ascii_digit())?;
    let (product, version) = name.split_at(at);
    if product.is_empty() || !product.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    let (year, minor) = version.split_once('.')?;
    let ok = |s: &str| !s.is_empty() && s.len() <= 4 && s.chars().all(|c| c.is_ascii_digit());
    if year.len() != 4 || !ok(year) || !ok(minor) {
        return None;
    }
    Some((product, (year.parse().ok()?, minor.parse().ok()?), version))
}

fn product_label(product: &str) -> &str {
    match product {
        "IntelliJIdea" => "IntelliJ IDEA",
        "IdeaIC" => "IntelliJ IDEA Community Edition",
        "PyCharmCE" => "PyCharm Community Edition",
        "AndroidStudio" => "Android Studio",
        "AndroidStudioPreview" => "Android Studio Preview",
        other => other,
    }
}
