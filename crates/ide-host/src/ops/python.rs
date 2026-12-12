use crate::project::Project;
use ide_core::IdeResult;
use ide_dap::LaunchConfig;
use ide_workspace::roots::{RootKind, SourceFolder};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

/// The project's import roots, put on `PYTHONPATH` by runs, debug sessions and consoles.
pub(super) fn paths(project: &Project) -> Vec<PathBuf> {
    import_roots(&project.root, project.content_roots(), &project.roots().roots)
}

/// `root`, the content roots, then the Source and Test roots. A detected root that is itself a
/// package (it holds `__init__.py`, like an Odoo addon or its `tests` folder) is left out:
/// importing from it would give its modules a second top-level name, and a project with
/// thousands of them made `PYTHONPATH` longer than a process environment can hold (#7083).
/// Folders the user marked always count.
fn import_roots(root: &Path, content_roots: Vec<PathBuf>, roots: &[SourceFolder]) -> Vec<PathBuf> {
    let mut paths = vec![root.to_path_buf()];
    paths.extend(content_roots);
    let mut seen: HashSet<PathBuf> = paths.iter().cloned().collect();
    for folder in roots {
        if !matches!(folder.kind, RootKind::Source | RootKind::Test) {
            continue;
        }
        let path = root.join(&folder.path);
        if folder.detected_from.is_some() && path.join("__init__.py").is_file() {
            continue;
        }
        if seen.insert(path.clone()) {
            paths.push(path);
        }
    }
    paths
}

/// `paths` plus the folders added to the paths of the interpreter a launch uses (All
/// Interpreters › Show Paths): `command` when it names a Python executable, else the
/// interpreter of the project or workspace member at `near`. Run, Debug and the console
/// resolve it the same way, so the same file imports the same modules in each.
pub(super) fn with_user_paths(
    mut paths: Vec<PathBuf>,
    config_dir: &Path,
    project: &Project,
    command: Option<&str>,
    near: Option<&Path>,
) -> Vec<PathBuf> {
    if let Some(python) = launch_python(config_dir, project, command, near) {
        for path in ide_sdk::apply::interpreter_user_paths(&python, &project.settings.effective()) {
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    paths
}

/// The interpreter a launch uses: `command` when it names a Python executable, else the
/// interpreter of the project or workspace member at `near`.
fn launch_python(config_dir: &Path, project: &Project, command: Option<&str>, near: Option<&Path>) -> Option<PathBuf> {
    let named = command
        .filter(|c| ide_sdk::apply::is_python_command(c))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .map(|p| ide_core::project_roots::resolve(&project.root, &p));
    named.or_else(|| super::sdk::effective_python(config_dir, project, near))
}

/// The conda environment of the interpreter a launch uses ([`launch_python`]), to activate.
pub(super) fn conda_prefix(
    config_dir: &Path,
    project: &Project,
    command: Option<&str>,
    near: Option<&Path>,
) -> Option<PathBuf> {
    ide_sdk::apply::conda_env_prefix(&launch_python(config_dir, project, command, near)?)
}

/// The interpreter a debugpy launch names (`"python": "<executable>"`), if it names one.
pub(super) fn debug_python(config: &LaunchConfig) -> Option<String> {
    let extra: serde_json::Value = serde_json::from_str(config.extra_json.as_deref()?).ok()?;
    extra.get("python")?.as_str().map(str::to_owned)
}

/// Adds the project's import paths to a debugpy launch's environment.
pub(super) fn prepare_debug(config: &mut LaunchConfig, paths: &[PathBuf], conda: Option<&Path>) -> IdeResult<()> {
    // Adapter-specific env takes precedence over the common launch fields in DAP.
    let mut extra: Option<serde_json::Value> = config.extra_json.as_deref().and_then(|s| serde_json::from_str(s).ok());
    // A custom adapter may run on another host; local paths are not portable.
    if extra.as_ref().is_some_and(|e| e.get("debugServer").is_some()) {
        return Ok(());
    }
    if let Some(env) = extra.as_mut().and_then(|e| e.get_mut("env")) {
        if env.is_null() {
            *env = serde_json::json!({});
        }
        let Some(object) = env.as_object_mut() else {
            return Ok(());
        };
        let mut vars: BTreeMap<String, String> =
            object.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect();
        let inherit = !vars.contains_key("PYTHONPATH");
        let user_set: std::collections::HashSet<String> = vars.keys().cloned().collect();
        ide_run::python_path::extend(&mut vars, paths, inherit)?;
        if let Some(prefix) = conda {
            // debugpy hands this env to the debuggee: PATH must keep the inherited entries.
            ide_run::python_path::activate_conda(&mut vars, prefix, true, |k| user_set.contains(k))?;
        }
        for (key, value) in vars {
            object.insert(key, serde_json::json!(value));
        }
        config.extra_json = extra.map(|e| e.to_string());
    } else {
        let user_set: std::collections::HashSet<String> = config.env.keys().cloned().collect();
        ide_run::python_path::extend(&mut config.env, paths, true)?;
        if let Some(prefix) = conda {
            ide_run::python_path::activate_conda(&mut config.env, prefix, true, |k| user_set.contains(k))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn detected_package_folders_are_not_import_roots() {
        use ide_workspace::roots::{RootKind, SourceFolder};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for file in ["src/pkg/__init__.py", "addon/__init__.py", "addon/tests/__init__.py", "marked/__init__.py"] {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        std::fs::create_dir_all(root.join("tests")).unwrap();
        let folder = |path: &str, kind, detected: bool| SourceFolder {
            path: path.into(),
            kind,
            detected_from: detected.then(|| "pyproject.toml".into()),
        };
        let roots = [
            folder("src", RootKind::Source, true),
            folder("tests", RootKind::Test, true),
            folder("addon", RootKind::Source, true),
            folder("addon/tests", RootKind::Test, true),
            folder("marked", RootKind::Source, false),
            folder("build", RootKind::Excluded, true),
            folder("src", RootKind::Source, true),
        ];
        assert_eq!(
            super::import_roots(root, vec![], &roots),
            [root.to_path_buf(), root.join("src"), root.join("tests"), root.join("marked")],
            "detected packages are left out, a folder the user marked stays, no duplicates"
        );
    }

    use super::*;

    #[test]
    fn debug_activates_the_interpreters_conda_environment() {
        let root = std::env::temp_dir().join("project");
        let prefix = std::env::temp_dir().join("miniforge3").join("envs").join("ds");
        let mut config = LaunchConfig {
            name: "Python".into(),
            adapter: "debugpy".into(),
            request: "launch".into(),
            program: None,
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            // A PYTHONPATH of its own must not cut PATH down to the environment's folders.
            extra_json: Some(
                serde_json::json!({"env": {"CONDA_DEFAULT_ENV": "mine", "PYTHONPATH": "src"}}).to_string(),
            ),
        };
        prepare_debug(&mut config, std::slice::from_ref(&root), Some(&prefix)).unwrap();
        let value: serde_json::Value = serde_json::from_str(config.extra_json.as_deref().unwrap()).unwrap();
        let env = &value["env"];
        assert_eq!(env["CONDA_PREFIX"], prefix.to_string_lossy().as_ref());
        assert_eq!(env["CONDA_DEFAULT_ENV"], "mine");
        let path = env.as_object().unwrap().iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).unwrap().1;
        let path: Vec<_> = std::env::split_paths(path.as_str().unwrap()).collect();
        assert!(path[0].starts_with(&prefix), "{path:?}");
        let inherited = ide_run::system_env().into_iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).unwrap().1;
        let system = std::env::split_paths(&inherited).next().unwrap();
        assert!(path.contains(&system), "{path:?} lacks {system:?}");
    }

    #[test]
    fn debug_preserves_remote_paths_and_handles_null_env() {
        let root = std::env::temp_dir().join("project");
        let mut config = LaunchConfig {
            name: "Python".into(),
            adapter: "debugpy".into(),
            request: "launch".into(),
            program: None,
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            extra_json: Some(serde_json::json!({"env": null, "debugServer": "remote:5678"}).to_string()),
        };
        let before = config.extra_json.clone();
        prepare_debug(&mut config, std::slice::from_ref(&root), None).unwrap();
        assert_eq!(config.extra_json, before);
        assert!(config.env.is_empty());
        config.extra_json = Some(serde_json::json!({"env": null}).to_string());
        prepare_debug(&mut config, std::slice::from_ref(&root), None).unwrap();
        let value: serde_json::Value = serde_json::from_str(config.extra_json.as_deref().unwrap()).unwrap();
        let paths = std::env::split_paths(value["env"]["PYTHONPATH"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(paths[0], root);
    }

    #[test]
    fn debug_uses_the_effective_environment_field() {
        for extra in [false, true] {
            let root = std::env::temp_dir().join("project");
            let vendor = root.join("vendor");
            let vars = BTreeMap::from([("PYTHONPATH".into(), vendor.to_string_lossy().into_owned())]);
            let mut config = LaunchConfig {
                name: "Python".into(),
                adapter: "debugpy".into(),
                request: "launch".into(),
                program: Some("app/main.py".into()),
                args: vec![],
                cwd: None,
                env: vars.clone(),
                extra_json: extra.then(|| serde_json::json!({"env": vars}).to_string()),
            };
            prepare_debug(&mut config, std::slice::from_ref(&root), None).unwrap();
            let vars: BTreeMap<String, String> = if extra {
                let value: serde_json::Value = serde_json::from_str(config.extra_json.as_deref().unwrap()).unwrap();
                serde_json::from_value(value["env"].clone()).unwrap()
            } else {
                config.env
            };
            assert_eq!(std::env::split_paths(&vars["PYTHONPATH"]).collect::<Vec<_>>(), [root, vendor]);
        }
    }
}
