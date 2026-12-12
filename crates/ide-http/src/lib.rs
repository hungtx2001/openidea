//! HTTP transport for the backend: one place builds every HTTP client (TLS with the
//! platform's certificates, timeouts, and the proxy of System Settings › HTTP Proxy),
//! and [`tunnel`] connects protocols reqwest does not speak through that same proxy.

pub mod client;
#[cfg(target_os = "macos")]
mod pac;
#[cfg(target_os = "macos")]
pub use pac::system_pac_route;
pub mod tunnel;
