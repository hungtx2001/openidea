use crate::Host;
use ide_command::command;
use ide_core::{IdeError, IdeResult};
use ide_run::RunConfig;
use ide_run::import::{RunImport, RunImportSource};
use std::sync::Arc;

#[command(trust = trusted)]
pub async fn run_dotnet_resolve(host: &Host, window: &str, config: RunConfig, debug: bool) -> IdeResult<RunConfig> {
    host.require_trust(window)?;
    if !matches!(config.kind.as_str(), "dotnet" | "dotnet-test")
        || config.extras.target.as_ref().is_some_and(|s| !s.is_empty())
    {
        return Err(IdeError::invalid(".NET Project requires the local machine"));
    }
    let project = host.project(window)?;
    let mut config = host.blocking(move || ide_run::dotnet::resolve(&project.root, config)).await?;
    if debug {
        let root = host.project(window)?.root.clone();
        let target = ide_run::dotnet::target_path(&root, &config).await?;
        config.extras.params.insert("targetPath".into(), target);
    }
    Ok(config)
}

/// Lists a .NET test project's tests without running them (Unit Tests tool window): its last
/// listing while its assembly is unchanged, the rebuilt assembly's tests after a build, and with
/// `refresh` (or nothing listed yet) the tests of a fresh build.
#[command(trust = trusted)]
pub async fn run_dotnet_discover_tests(
    host: &Host,
    window: &str,
    project: String,
    framework: String,
    refresh: bool,
    request: ide_core::RequestId,
) -> IdeResult<ide_run::dotnet_tests::DotnetTestDiscovery> {
    host.require_trust(window)?;
    let opened = host.project(window)?;
    let path = opened.root.join(project);
    let cache = opened.cache_dir.join("dotnet-tests.json");
    let cancel = host.begin_project_request(window, request);
    let result =
        host.blocking(move || ide_run::dotnet_tests::discover(&path, &framework, &cache, refresh, &cancel)).await;
    host.end_request(request);
    result
}

/// The tests of an `xcodebuild test` result bundle, as `xcresulttool` reports them (JSON).
#[command(trust = trusted)]
pub async fn run_xcode_test_results(host: &Host, window: &str, bundle: std::path::PathBuf) -> IdeResult<String> {
    host.require_trust(window)?;
    if bundle.extension().is_none_or(|e| e != "xcresult") {
        return Err(IdeError::invalid("Not an Xcode result bundle"));
    }
    let mut cmd = tokio::process::Command::new("xcrun");
    // The project's Xcode reads the bundle its `xcodebuild` wrote.
    cmd.current_dir(&host.project(window)?.root);
    cmd.args(["xcresulttool", "get", "test-results", "tests", "--compact", "--path"]).arg(&bundle);
    ide_core::process::prepare(cmd.as_std_mut());
    let out = cmd.output().await?;
    if !out.status.success() {
        return Err(IdeError::internal(String::from_utf8_lossy(&out.stderr).trim().to_owned()));
    }
    String::from_utf8(out.stdout).map_err(|e| IdeError::internal(e.to_string()))
}

fn application_cache(project: &crate::project::Project, id: &str) -> std::path::PathBuf {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    id.hash(&mut hash);
    project.cache_dir.join("application-update").join(format!("{:x}", hash.finish()))
}

#[command(trust = trusted)]
pub async fn run_application_build(
    host: &Host,
    window: &str,
    config: RunConfig,
    module: std::path::PathBuf,
) -> IdeResult<RunConfig> {
    host.require_trust(window)?;
    if config.kind != "spring-boot" || config.extras.target.as_ref().is_some_and(|t| !t.is_empty()) {
        return Err(IdeError::invalid("Application resource updates require a local Spring Boot configuration"));
    }
    let project = host.project(window)?;
    tokio::task::spawn_blocking(move || {
        let model = crate::ops::build::load(&project.root, &project.build_cache_dir(), &project.settings.effective());
        let plan = ide_build::application_update::plan(
            &project.root,
            &model,
            &module,
            &application_cache(&project, &config.id),
        )?;
        let mut env = plan.env;
        env.extend(config.env);
        Ok(RunConfig {
            id: format!("application-build:{}", config.id),
            name: format!("Update {}", config.name),
            kind: plan.kind.into(),
            command: plan.command,
            args: plan.args,
            cwd: Some(project.root.join(plan.cwd).into()),
            env,
            detected: false,
            is_test: false,
            allow_parallel: false,
            extras: ide_run::RunExtras {
                include_system_env: config.extras.include_system_env,
                env_files: config.extras.env_files,
                ..Default::default()
            },
        })
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

#[command(trust = trusted)]
pub async fn run_application_publish(
    host: &Host,
    window: &str,
    config: RunConfig,
    class_paths: Vec<String>,
    main_class: String,
) -> IdeResult<()> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    tokio::task::spawn_blocking(move || {
        ide_build::application_update::publish(
            &project.root,
            &application_cache(&project, &config.id),
            &class_paths,
            &main_class,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Configuration templates: per-type defaults applied to new configurations.
#[command(trust = trusted)]
pub async fn run_templates(host: &Host, window: &str) -> IdeResult<Vec<RunConfig>> {
    let root = host.project(window)?.root.clone();
    crate::ops::blocking(move || ide_run::load_templates(&root)).await
}

#[command(trust = trusted)]
pub async fn run_save_templates(host: &Host, window: &str, templates: Vec<RunConfig>) -> IdeResult<()> {
    let root = host.project(window)?.root.clone();
    crate::ops::blocking(move || ide_run::save_templates(&root, &templates)).await
}

/// Project files run configurations can be imported from (`.vscode/launch.json`).
#[command(trust = trusted)]
pub async fn run_import_sources(host: &Host, window: &str) -> IdeResult<Vec<RunImportSource>> {
    let root = host.project(window)?.root.clone();
    crate::ops::blocking(move || Ok(ide_run::import::available(&root))).await
}

/// Configurations read from `source`, not saved; names already in `existing` are skipped.
#[command(trust = trusted)]
pub async fn run_import_configs(
    host: &Host,
    window: &str,
    source: RunImportSource,
    existing: Vec<RunConfig>,
) -> IdeResult<RunImport> {
    // `existing`: the configurations being edited.
    host.require_trust(window)?;
    let root = host.project(window)?.root.clone();
    crate::ops::blocking(move || ide_run::import_configs(&root, source, &existing)).await
}

/// The environment runs inherit when "Include system environment variables" is on.
#[command(trust = always)]
pub fn run_system_env() -> std::collections::BTreeMap<String, String> {
    ide_run::system_env()
}

/// Writes the Gradle init script adding `jvm_args` to the JVMs the build forks; returns its path.
#[command(trust = always)]
pub async fn run_gradle_jvm_args_script(jvm_args: Vec<String>) -> IdeResult<String> {
    // The forked JVMs: `bootRun`, `run`, tests; the path is for `--init-script`.
    tokio::task::spawn_blocking(move || {
        ide_run::gradle_jvm::default_dir()
            .and_then(|dir| ide_run::gradle_jvm::write_init_script(&dir, &jvm_args))
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|e| IdeError::internal(format!("cannot write the Gradle init script: {e}")))
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Writes one of the IDE's Gradle init scripts where the build runs; returns its path.
#[command(trust = trusted)]
pub async fn run_gradle_init_script(name: String, text: String) -> IdeResult<String> {
    // `text`; the file is named `<name>-<hash>`, for `--init-script`.
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(IdeError::invalid(format!("invalid init script name {name:?}")));
    }
    tokio::task::spawn_blocking(move || {
        ide_run::gradle_jvm::default_dir()
            .and_then(|dir| ide_run::gradle_jvm::write_script(&dir, &name, &text))
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|e| IdeError::internal(format!("cannot write the Gradle init script: {e}")))
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Results from the JUnit XML reports (Surefire, Failsafe, Gradle) changed by `run`.
/// Without a run id, read reports in `module` written since `since_ms` (Unix epoch, ms).
#[command(trust = trusted)]
pub async fn run_test_reports(
    host: &Arc<Host>,
    window: &str,
    module: Option<std::path::PathBuf>,
    since_ms: f64,
    run: Option<ide_core::RunId>,
) -> IdeResult<Vec<ide_run::junit::TestCaseReport>> {
    let root = host.project(window)?.root.clone();
    let since = std::time::UNIX_EPOCH + std::time::Duration::from_millis(since_ms.max(0.0) as u64);
    if let Some(run) = run {
        let host = Arc::clone(host);
        return crate::ops::blocking_value(move || host.processes.test_reports(run, &root, since)).await;
    }
    let dir = module.map(|m| root.join(m)).unwrap_or(root);
    tokio::task::spawn_blocking(move || ide_run::junit::read_reports(&ide_run::junit::report_dirs(&dir), since))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))
}

ide_command::domain!(
    run_commands:
    run_application_build,
    run_application_publish,
    run_dotnet_discover_tests,
    run_dotnet_resolve,
    run_xcode_test_results,
    run_gradle_init_script,
    run_gradle_jvm_args_script,
    run_import_configs,
    run_import_sources,
    run_save_templates,
    run_system_env,
    run_templates,
    run_test_reports,
);

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reading_test_reports_does_not_stop_unrelated_runs() {
        use ide_core::RunId;
        use std::{sync::Arc, time::Duration};

        async fn exit_code(host: &Host, id: RunId) -> Option<i32> {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Some(code) = host.processes.exit_code(id).unwrap() {
                        break code;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap()
        }

        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let main = base.join("main");
        let other = base.join("other");
        let host = Arc::new(Host::new(crate::HostConfig::for_test(&base)));
        for (window, root) in [("main", &main), ("other", &other)] {
            std::fs::create_dir(root).unwrap();
            host.trust.decide(root, true, false).unwrap();
            host.open_project(window, root).unwrap();
        }

        let config = |id: &str, script: &str, terminal, is_test| RunConfig {
            id: id.into(),
            name: id.into(),
            kind: "shell".into(),
            command: "/bin/sh".into(),
            args: vec!["-ec".into(), script.into()],
            cwd: None,
            env: Default::default(),
            detected: false,
            is_test,
            allow_parallel: false,
            extras: ide_run::RunExtras {
                emulate_terminal: terminal,
                test_runner: if is_test { Some("jvm".into()) } else { None },
                ..Default::default()
            },
        };
        let waiting = "while [ ! -f release ]; do sleep 0.02; done";
        let mut runs = Vec::new();
        for (window, terminal) in [("main", false), ("other", true)] {
            let info = crate::ops::run::run_start(
                &host,
                window,
                config(window, waiting, terminal, false),
                crate::ops::Channel::new(|_| {}),
                None,
            )
            .await
            .unwrap();
            runs.push(info.id);
        }
        let test = crate::ops::run::run_start(
            &host,
            "main",
            config(
                "test",
                r#"mkdir -p target/surefire-reports
                printf '%s' '<testcase classname="Example" name="passes"/>' > target/surefire-reports/TEST-Example.xml"#,
                false,
                true,
            ),
            crate::ops::Channel::new(|_| {}),
            None,
        )
        .await
        .unwrap();
        assert_eq!(exit_code(&host, test.id).await, Some(0));

        let reports = run_test_reports(&host, "main", None, 0.0, Some(test.id)).await.unwrap();
        assert_eq!(reports.into_iter().map(|r| r.name).collect::<Vec<_>>(), ["passes"]);
        for root in [&main, &other] {
            std::fs::write(root.join("release"), "").unwrap();
        }
        for id in runs {
            assert_eq!(exit_code(&host, id).await, Some(0), "reading reports must not interrupt a live process");
        }
        host.close_project("main");
        host.close_project("other");
    }
}
