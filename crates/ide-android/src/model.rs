//! What device discovery reports: the devices `adb` lists and the simulators `simctl` lists.

use serde::{Deserialize, Serialize};
use specta::Type;

/// One entry of `adb devices -l`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidDevice {
    /// `adb -s` value: a USB serial number, `emulator-5554`, or `host:port`.
    pub serial: String,
    /// `device` (usable), `offline`, `unauthorized` or `no permissions`.
    pub state: String,
    pub model: Option<String>,
    pub product: Option<String>,
    /// The device's own name from the build (`ro.product.device`).
    pub device: Option<String>,
    pub transport_id: Option<String>,
}

impl AndroidDevice {
    /// Ready for `install`.
    pub fn is_online(&self) -> bool {
        self.state == "device"
    }

    /// What the picker calls it: the model when known, the serial otherwise.
    pub fn label(&self) -> &str {
        self.model.as_deref().filter(|m| !m.trim().is_empty()).unwrap_or(&self.serial)
    }
}

/// Parses `adb devices -l` output; the daemon's chatter on stderr is not included.
pub fn parse_devices(output: &str) -> Vec<AndroidDevice> {
    let mut devices: Vec<AndroidDevice> = Vec::new();
    for line in output.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() || line.starts_with("List of devices") || line.starts_with('*') {
            continue;
        }
        let mut fields = line.split_whitespace();
        let (Some(serial), Some(state)) = (fields.next(), fields.next()) else {
            continue;
        };
        // "no permissions (user in plugdev group; are your udev rules wrong?)"
        // is the one state that carries spaces; the rest is a `key:value` list.
        let mut device = AndroidDevice {
            serial: serial.to_owned(),
            state: state.to_owned(),
            model: None,
            product: None,
            device: None,
            transport_id: None,
        };
        if device.state == "no" {
            device.state = "no permissions".to_owned();
            devices.push(device);
            continue;
        }
        for field in fields {
            let Some((key, value)) = field.split_once(':') else {
                continue;
            };
            match key {
                "model" => device.model = Some(value.to_owned()),
                "product" => device.product = Some(value.to_owned()),
                "device" => device.device = Some(value.to_owned()),
                "transport_id" => device.transport_id = Some(value.to_owned()),
                _ => {}
            }
        }
        devices.push(device);
    }
    // Online first, then by name, so the picker's default is the device in hand.
    devices.sort_by(|a, b| b.is_online().cmp(&a.is_online()).then_with(|| a.serial.cmp(&b.serial)));
    devices
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_adb_devices_with_attributes() {
        let out = "\
List of devices attached
HT7A1B2C3D4           device product:generic model:Generic_Phone device:generic transport_id:1
emulator-5554          offline transport_id:2
0123456789ABCDEF       unauthorized usb:1-1 transport_id:3

";
        let devices = parse_devices(out);
        assert_eq!(devices.len(), 3);
        // Online first, then by serial.
        assert_eq!(devices[0].serial, "HT7A1B2C3D4");
        assert_eq!(devices[0].state, "device");
        assert_eq!(devices[0].model.as_deref(), Some("Generic_Phone"));
        assert_eq!(devices[0].transport_id.as_deref(), Some("1"));
        assert!(devices[0].is_online());
        assert_eq!(devices[1].serial, "0123456789ABCDEF");
        assert_eq!(devices[1].state, "unauthorized");
        assert_eq!(devices[1].label(), "0123456789ABCDEF");
        assert_eq!(devices[2].serial, "emulator-5554");
        assert!(!devices[2].is_online());
    }

    #[test]
    fn reads_adb_devices_when_the_list_is_empty() {
        assert!(parse_devices("List of devices attached\n\n").is_empty());
    }

    #[test]
    fn reads_no_permissions() {
        let devices = parse_devices("ABC\tno permissions (user in plugdev group; are your udev rules wrong?)\n");
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].state, "no permissions");
    }
}
