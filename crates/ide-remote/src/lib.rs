//! Remote work over SSH: run configurations on run targets ([`target`], deployment sync in
//! [`deploy`] and [`mapping`]; Docker and Compose ones in [`docker`], WSL ones in [`wsl`]),
//! remote file browsing, and downloads from remote projects ([`transfer`]).

pub mod container_tunnel;
pub mod deploy;
pub mod devcontainer;
pub mod docker;
pub mod import;
pub mod mapping;
pub mod path;
pub mod service;
pub mod target;
pub mod transfer;
pub mod wsl;

pub use deploy::{
    Deployment, DeploymentCoverage, SyncAction, SyncEntry, SyncStatus, SyncStep, TransferReport, coverage,
};
pub use mapping::{Excludes, Mappings, ResolvedMapping};
pub use service::RemoteService;
pub use target::{RemoteRuns, RemoteStart};
pub use transfer::{download_entry_to, download_into};
