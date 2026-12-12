//! Runs configurations on SSH run targets.

use crate::deploy::{Deployment, FileStamp, SyncStatus, status};
use crate::mapping::{Excludes, Mappings, posix};
use crate::target::{RemoteRuns, RemoteStart, SyncFn, rewrite_external_classpath};
use ide_core::remote_settings::{DeploymentServer, DeploymentSettings, RunTarget};
use ide_core::settings::Settings;
use ide_core::{CancellationToken, IdeError, IdeResult, SharedSink};
use ide_run::{OutputChunk, RunConfig, RunInfo};
use ide_ssh::sftp::{join, mtime_of};
use ide_ssh::{RemoteFs, SshManager};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct RemoteService {
    ssh: Arc<SshManager>,
    pub runs: RemoteRuns,
}

/// The run target `id` of `settings`.
pub fn run_target(settings: &Settings, id: &str) -> IdeResult<RunTarget> {
    settings
        .run_targets
        .iter()
        .find(|t| t.id == id)
        .cloned()
        .ok_or_else(|| IdeError::not_found(format!("no run target {id} (Settings › Run Targets)")))
}

impl RemoteService {
    pub fn new(ssh: Arc<SshManager>) -> Self {
        Self { ssh, runs: RemoteRuns::new() }
    }

    /// Starts `config` on its run target.
    pub async fn run(
        &self,
        settings: &Settings,
        root: &Path,
        config: &RunConfig,
        sink: SharedSink,
        on_output: Box<dyn Fn(OutputChunk) + Send + Sync>,
    ) -> IdeResult<RunInfo> {
        let target_id = config.extras.target.as_deref().unwrap_or_default();
        let target = run_target(settings, target_id)?;
        if target.kind != ide_core::remote_settings::RunTargetKind::Ssh {
            return Err(IdeError::internal("container and WSL run targets start as local runs"));
        }
        let session = self.ssh.session(&target.ssh_config).await?;
        let fs = RemoteFs::new(session.sftp().await?).with_shell(session.clone());
        let folder = if target.project_root.trim().is_empty() {
            format!(
                "~/{}",
                root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "project".into())
            )
        } else {
            target.project_root.clone()
        };
        let remote_root = fs.resolve(&folder).await;
        let remote_root = match remote_root {
            Ok(r) => r,
            Err(e) => {
                fs.close().await;
                return Err(e);
            }
        };
        // #2641: the resolved `-cp` may reference jars outside the project root
        // (`~/.m2`), which deployment sync never uploads. Mirror them under the
        // deployment and rewrite the command onto the remote copies. Entries inside
        // the project root are untouched: `target_command` maps those already.
        let (args, libraries) = rewrite_external_classpath(&config.args, root, &remote_root);
        let mut config = config.clone();
        config.args = args;
        for (local, _) in &libraries {
            if !local.exists() {
                fs.close().await;
                return Err(IdeError::invalid(format!(
                    "cannot run on '{}': classpath entry {} does not exist on this machine; \
                     package the application (for example `mvn package`) or fix the launch classpath",
                    target.name,
                    local.display()
                )));
            }
        }
        let sync: Option<SyncFn> = if target.sync_before_run {
            let deployment = DeploymentSettings::default();
            let root = root.to_path_buf();
            let remote_root = remote_root.clone();
            let preserve_time = deployment.preserve_timestamps;
            Some(Box::new(move |out| {
                Box::pin(async move {
                    let server = DeploymentServer { root_path: remote_root.clone(), ..Default::default() };
                    let map = Mappings::new(&server, &root, &remote_root);
                    let exclude = Excludes::new(&deployment, &server, &remote_root);
                    let d = Deployment {
                        fs: &fs,
                        map: &map,
                        exclude: &exclude,
                        preserve_time: true,
                        cancel: CancellationToken::new(),
                    };
                    let started = std::time::Instant::now();
                    out(OutputChunk::System { text: format!("Comparing project files with {remote_root}...\n") });
                    let mut progress = |_: &str, _: usize, _: usize| {};
                    let report = d.push_changes(&root, &mut progress).await;
                    if report.is_ok() && !libraries.is_empty() {
                        out(OutputChunk::System {
                            text: format!("Checking {} external classpath entries...\n", libraries.len()),
                        });
                    }
                    let synced = match &report {
                        Ok(_) => sync_external_libraries(&fs, &libraries, preserve_time).await,
                        Err(_) => Ok(0),
                    };
                    fs.close().await;
                    let report = report?;
                    out(OutputChunk::System {
                        text: format!(
                            "Uploaded {} changed file(s) to {remote_root} in {:.1}s\n",
                            report.files,
                            started.elapsed().as_secs_f64()
                        ),
                    });
                    match report.errors.first() {
                        Some(e) => Err(IdeError::new(
                            ide_core::error::ErrorKind::Io,
                            format!("upload of {} failed: {}", e.path, e.message),
                        )),
                        None => {
                            let synced = synced?;
                            if synced > 0 {
                                out(OutputChunk::System {
                                    text: format!(
                                        "Synced {synced} external classpath file(s) to {remote_root}/.remote-libs\n"
                                    ),
                                });
                            }
                            Ok(())
                        }
                    }
                })
            }))
        } else {
            fs.close().await;
            None
        };
        let start = RemoteStart { session, target, root: root.to_path_buf(), remote_root, sync };
        Ok(self.runs.start(start, &config, sink, on_output))
    }
}

/// Uploads outside-root classpath entries to their mirrored remote copies,
/// skipping files the remote already has (same size and time). Returns the
/// uploaded count. Missing locals are rejected in `run` before the sync starts.
async fn sync_external_libraries(
    fs: &RemoteFs,
    libraries: &[(PathBuf, String)],
    preserve_time: bool,
) -> IdeResult<usize> {
    fn fail(path: &str, e: IdeError) -> IdeError {
        IdeError::new(ide_core::error::ErrorKind::Io, format!("sync of {path} failed: {}", e.message))
    }
    let mut files = Vec::new();
    for (local, remote_base) in libraries {
        if local.is_dir() {
            let walk = ignore::WalkBuilder::new(local).standard_filters(false).follow_links(false).build();
            for entry in walk.flatten() {
                let path = entry.path();
                // `is_file` (not the entry type): symlinked jars count.
                if !path.is_file() {
                    continue;
                }
                let Ok(rel) = path.strip_prefix(local) else { continue };
                files.push((path.to_path_buf(), join(remote_base, &posix(rel))));
            }
        } else {
            files.push((local.clone(), remote_base.clone()));
        }
    }
    // The remote copies are checked several at a time (one round trip each); uploads follow.
    use futures::stream::{self, StreamExt, TryStreamExt};
    let stale: Vec<(PathBuf, String)> = stream::iter(files)
        .map(|(file, remote)| async move {
            let size = std::fs::metadata(&file).map_err(|e| fail(&remote, e.into()))?.len();
            let local_stamp = FileStamp { size, mtime: mtime_of(&file) };
            let remote_stamp = match fs.stat(&remote).await.map_err(|e| fail(&remote, e))? {
                Some(e) if e.is_dir => {
                    return Err(IdeError::invalid(format!("cannot sync onto the folder {remote}")));
                }
                Some(e) => Some(FileStamp { size: e.size, mtime: e.mtime }),
                None => None,
            };
            let same = matches!(status(Some(local_stamp), remote_stamp), SyncStatus::Same);
            Ok((!same).then_some((file, remote)))
        })
        .buffered(crate::deploy::LIST_CONCURRENCY)
        .try_filter_map(|x| async move { Ok(x) })
        .try_collect()
        .await?;
    for (file, remote) in &stale {
        fs.upload(file, remote, preserve_time).await.map_err(|e| fail(remote, e))?;
    }
    Ok(stale.len())
}

/// Whether writing `path` stays in the download folder `root` (canonical): its closest
/// existing ancestor resolves inside it, and `path` itself is not a symbolic link, so a link
/// already in the folder can't send a download elsewhere.
pub(crate) async fn stays_inside(root: &Path, path: &Path) -> bool {
    if tokio::fs::symlink_metadata(path).await.is_ok_and(|m| m.file_type().is_symlink()) {
        return false;
    }
    let mut existing = path;
    loop {
        match tokio::fs::canonicalize(existing).await {
            Ok(real) => return real.starts_with(root),
            Err(_) => match existing.parent() {
                Some(parent) => existing = parent,
                None => return false,
            },
        }
    }
}
