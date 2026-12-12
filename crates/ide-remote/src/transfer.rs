//! Downloading remote files into a local folder, without writing outside it.

use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_ssh::{RemoteEntry, RemoteFs};
use std::path::{Path, PathBuf};

use crate::deploy::TransferReport;

/// Files and folders under remote folder `dir` (symlinked folders are not followed).
/// `remotes` (folders recursively) into the local folder `dir`, each under its own name, without
/// the remote path above it; existing files are replaced. The project view's Download to… in a
/// remote project.
pub async fn download_into(
    fs: &RemoteFs,
    remotes: &[String],
    dir: &Path,
    cancel: &CancellationToken,
    progress: &mut (dyn FnMut(&str, usize, usize) + Send),
) -> IdeResult<TransferReport> {
    let mut report = TransferReport::default();
    let mut folders = Vec::new();
    let mut jobs = Vec::new();
    for remote in remotes {
        let Some(top) = download_target(dir, remote, remote) else {
            report.skipped += 1;
            continue;
        };
        match fs.stat(remote).await {
            Ok(Some(e)) if e.is_dir => {
                folders.push(top);
                let mut entries = Vec::new();
                if let Err(e) = remote_tree(fs, remote, cancel, &mut entries).await {
                    report.fail(remote.clone(), e);
                }
                for entry in entries {
                    match download_target(dir, remote, &entry.path) {
                        Some(local) if entry.is_dir => folders.push(local),
                        Some(local) => jobs.push((entry.path, local)),
                        None => report.skipped += 1,
                    }
                }
            }
            Ok(Some(_)) => jobs.push((remote.clone(), top)),
            Ok(None) => report.fail(remote.clone(), IdeError::not_found(format!("{remote} does not exist"))),
            Err(e) => report.fail(remote.clone(), e),
        }
    }
    let root = tokio::fs::canonicalize(dir).await?;
    for folder in &folders {
        if !stays_inside(&root, folder).await {
            report.fail(folder.display().to_string(), outside(folder));
        } else if let Err(e) = tokio::fs::create_dir_all(folder).await {
            report.fail(folder.display().to_string(), e.into());
        }
    }
    for (i, (remote, local)) in jobs.iter().enumerate() {
        if cancel.is_cancelled() {
            break;
        }
        progress(remote, i, jobs.len());
        if !stays_inside(&root, local).await {
            report.fail(remote.clone(), outside(local));
            continue;
        }
        if let Some(parent) = local.parent()
            && let Err(e) = tokio::fs::create_dir_all(parent).await
        {
            report.fail(remote.clone(), e.into());
            continue;
        }
        match fs.download(remote, local).await {
            Ok(()) => report.files += 1,
            Err(e) => report.fail(remote.clone(), e),
        }
    }
    Ok(report)
}

/// Downloads a single remote file or directory directly to the exact local path `dest`.
/// Unlike [`download_into`], `dest` is the item's own path (including any collision rename chosen
/// by Finder for an `NSFilePromiseProvider` drop), not the parent folder.
pub async fn download_entry_to(
    fs: &RemoteFs,
    remote: &str,
    dest: &Path,
    cancel: &CancellationToken,
    progress: &mut (dyn FnMut(&str, usize, usize) + Send),
) -> IdeResult<TransferReport> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let parent = dest.parent().ok_or_else(|| IdeError::invalid(format!("invalid destination: {}", dest.display())))?;
    let parent_root = tokio::fs::canonicalize(parent).await?;
    if !stays_inside(&parent_root, dest).await {
        return Err(outside(dest));
    }
    let entry = fs.stat(remote).await?.ok_or_else(|| IdeError::not_found(format!("{remote} does not exist")))?;
    let mut report = TransferReport::default();
    if !entry.is_dir {
        progress(remote, 0, 1);
        fs.download_cancellable(remote, dest, cancel).await?;
        report.files = 1;
        return Ok(report);
    }
    tokio::fs::create_dir_all(dest).await?;
    let root = tokio::fs::canonicalize(dest).await?;
    let mut entries = Vec::new();
    remote_tree(fs, remote, cancel, &mut entries).await?;
    let mut folders = Vec::new();
    let mut jobs = Vec::new();
    for child in entries {
        match relative_download_target(dest, remote, &child.path) {
            Some(local) if child.is_dir => folders.push(local),
            Some(local) => jobs.push((child.path, local)),
            None => report.skipped += 1,
        }
    }
    for folder in &folders {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !stays_inside(&root, folder).await {
            report.fail(folder.display().to_string(), outside(folder));
        } else if let Err(e) = tokio::fs::create_dir_all(folder).await {
            report.fail(folder.display().to_string(), e.into());
        }
    }
    for (i, (remote_file, local)) in jobs.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        progress(remote_file, i, jobs.len());
        if !stays_inside(&root, local).await {
            report.fail(remote_file.clone(), outside(local));
            continue;
        }
        if let Some(dir) = local.parent()
            && let Err(e) = tokio::fs::create_dir_all(dir).await
        {
            report.fail(remote_file.clone(), e.into());
            continue;
        }
        match fs.download_cancellable(remote_file, local, cancel).await {
            Ok(()) => report.files += 1,
            Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => return Err(e),
            Err(e) => report.fail(remote_file.clone(), e),
        }
    }
    Ok(report)
}

async fn remote_tree(
    fs: &RemoteFs,
    dir: &str,
    cancel: &CancellationToken,
    out: &mut Vec<RemoteEntry>,
) -> IdeResult<()> {
    for e in fs.list(dir).await? {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let descend = e.is_dir && !e.is_symlink;
        let path = e.path.clone();
        out.push(e);
        if descend {
            Box::pin(remote_tree(fs, &path, cancel, out)).await?;
        }
    }
    Ok(())
}

/// Whether writing `path` stays in the download folder `root` (canonical): its closest
/// existing ancestor resolves inside it, and `path` itself is not a symbolic link, so a link
/// already in the folder can't send a download elsewhere.
async fn stays_inside(root: &Path, path: &Path) -> bool {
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

fn outside(path: &Path) -> IdeError {
    IdeError::invalid(format!("{} leads outside the download folder through a symbolic link", path.display()))
}

fn download_target(dir: &Path, selected: &str, path: &str) -> Option<PathBuf> {
    let selected = selected.trim_end_matches('/');
    let name = selected.rsplit('/').next()?;
    let rest = path.trim_end_matches('/').strip_prefix(selected)?;
    if !rest.is_empty() && !rest.starts_with('/') {
        return None;
    }
    let mut local = dir.to_path_buf();
    for part in std::iter::once(name).chain(rest.split('/').filter(|p| !p.is_empty())) {
        if matches!(part, "" | "." | "..") || part.contains('\\') || (cfg!(windows) && part.contains(':')) {
            return None;
        }
        local.push(part);
    }
    Some(local)
}

/// Where remote `path` below `selected` lands directly inside `dest` (`dest/<rest>`).
fn relative_download_target(dest: &Path, selected: &str, path: &str) -> Option<PathBuf> {
    let selected = selected.trim_end_matches('/');
    let trimmed = path.trim_end_matches('/');
    let rest = if selected.is_empty() {
        trimmed.strip_prefix('/')?
    } else {
        let rest = trimmed.strip_prefix(selected)?;
        if !rest.is_empty() && !rest.starts_with('/') {
            return None;
        }
        rest
    };
    let mut local = dest.to_path_buf();
    for part in rest.split('/').filter(|p| !p.is_empty()) {
        if matches!(part, "" | "." | "..") || part.contains('\\') || (cfg!(windows) && part.contains(':')) {
            return None;
        }
        local.push(part);
    }
    Some(local)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downloads_keep_only_the_selected_name() {
        let dir = Path::new("/p/project");
        let selected = "/home/u/www/site/current/drush";
        assert_eq!(download_target(dir, selected, selected), Some(dir.join("drush")));
        assert_eq!(download_target(dir, "/home/u/www/site/current/drush/", selected), Some(dir.join("drush")));
        assert_eq!(
            download_target(dir, selected, "/home/u/www/site/current/drush/src/a.php"),
            Some(dir.join("drush").join("src").join("a.php"))
        );
        assert_eq!(download_target(dir, "/srv/app.log", "/srv/app.log"), Some(dir.join("app.log")));
    }

    #[test]
    fn names_that_would_leave_the_folder_are_refused() {
        let dir = Path::new("/p/project");
        assert_eq!(download_target(dir, "/srv/a", "/srv/a/../../etc/passwd"), None);
        assert_eq!(download_target(dir, "/srv/a", "/srv/ab/x"), None, "a sibling with the same prefix");
        assert_eq!(download_target(dir, "/", "/etc"), None, "the root has no name");
        assert_eq!(download_target(dir, "/srv/..", "/srv/.."), None);
    }

    #[test]
    fn relative_targets_map_directly_under_renamed_destinations() {
        let dest = Path::new("/Users/dev/Desktop/logs 2");
        assert_eq!(
            relative_download_target(dest, "/srv/app/logs", "/srv/app/logs/sub/out.txt"),
            Some(dest.join("sub").join("out.txt"))
        );
        assert_eq!(relative_download_target(dest, "/srv/app/logs/", "/srv/app/logs/a.txt"), Some(dest.join("a.txt")));
        assert_eq!(relative_download_target(dest, "/srv/app/logs", "/srv/app/logs/../escape"), None);
        assert_eq!(relative_download_target(dest, "/srv/app/logs", "/srv/app/logs2/x"), None);
    }
}
