#[path = "../common/mod.rs"]
mod common;

mod attached_excludes;
mod binary_args;
#[cfg(unix)]
mod close_project;
mod csharpier;
mod data_dirs;
mod directory_sync;
mod external_log;
mod gradle_linkage;
mod ilspy;
mod java_build;
mod jdtls_excluded_checkout;
mod light_edit;
mod maven_external;
mod nav_inheritance;
#[cfg(windows)]
mod network_images;
mod open_project;
mod pom_encoding;
mod properties;
mod pytest_fixtures;
mod python_move;
mod python_rename_comments;
mod python_signature;
mod python_signature_ops;
mod replace_all;
mod roslyn_doc_comment;
mod roslyn_editorconfig;
mod roslyn_hints;
mod roslyn_metadata_as_source;
mod roslyn_project_references;
mod roslyn_unity;
mod rpc;
mod run_configs;
mod search_encoding;
mod settings_sync;
mod shared_project;

#[cfg(any(unix, windows))]
mod terminal_images;
mod trust;
#[cfg(unix)]
mod trust_git_binary;
mod trust_vcs_sweep;
mod unity;
mod vcs_backends;
mod vcs_blame_watch;
mod vcs_delete_added;
mod vcs_documents;
mod vcs_encoding;
mod vcs_flow;
mod vcs_roots;
mod vcs_shelf_roots;
mod vcs_watcher_moved_repository;
mod vcs_worktrees;
mod web_content_refs;
mod workspace_edits;
mod workspaces;
