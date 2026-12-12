//! Booted iOS Simulators, driven through `xcrun simctl` (macOS only).

use crate::process;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::process::Command;
use std::time::Duration;

const LIST: Duration = Duration::from_secs(20);

/// A booted simulator, as `simctl list devices booted -j` reports it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BootedSimulator {
    pub udid: String,
    pub name: String,
    /// e.g. `iOS 27.0`.
    pub runtime: String,
}

/// Booted simulators; empty off macOS or without Xcode, so nothing iOS-related shows there.
pub fn booted_simulators() -> ide_core::IdeResult<Vec<BootedSimulator>> {
    if !cfg!(target_os = "macos") {
        return Ok(Vec::new());
    }
    let mut cmd = Command::new("xcrun");
    cmd.args(["simctl", "list", "devices", "booted", "-j"]);
    match process::run(cmd, LIST, None) {
        Ok(out) if out.success => Ok(parse_simulators(&out.stdout)),
        // No Xcode (only the Command Line Tools, or none): there are no simulators.
        _ => Ok(Vec::new()),
    }
}

/// Parses `simctl list devices -j`, keeping booted devices.
pub fn parse_simulators(json: &str) -> Vec<BootedSimulator> {
    #[derive(Deserialize)]
    struct List {
        devices: std::collections::BTreeMap<String, Vec<Device>>,
    }
    #[derive(Deserialize)]
    struct Device {
        udid: String,
        name: String,
        state: String,
    }
    let Ok(list) = serde_json::from_str::<List>(json) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (runtime, devices) in list.devices {
        // "com.apple.CoreSimulator.SimRuntime.iOS-27-0" → "iOS 27.0"
        let short = runtime.rsplit('.').next().unwrap_or(&runtime);
        let runtime = short.split_once('-').map_or(short.to_owned(), |(os, v)| format!("{os} {}", v.replace('-', ".")));
        for d in devices.into_iter().filter(|d| d.state == "Booted") {
            out.push(BootedSimulator { udid: d.udid, name: d.name, runtime: runtime.clone() });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_booted_simulators() {
        let json = r#"{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-27-0":[
            {"udid":"A","name":"iPhone Air","state":"Booted","isAvailable":true},
            {"udid":"B","name":"iPhone 18","state":"Shutdown"}]}}"#;
        assert_eq!(
            parse_simulators(json),
            vec![BootedSimulator { udid: "A".into(), name: "iPhone Air".into(), runtime: "iOS 27.0".into() }]
        );
        assert!(parse_simulators("not json").is_empty());
    }
}
