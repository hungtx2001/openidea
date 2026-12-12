//! kotlin-lsp's import progress and log messages.

use crate::server::Server;
use serde_json::Value;
use std::path::PathBuf;

/// The server's name in `languages/kotlin.toml`.
pub const KOTLIN_LSP: &str = "kotlin-lsp";

/// The last `intellij/workspaceImportState` of the current instance.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ImportState {
    pub finished: bool,
    /// Workspace folders whose import did not succeed.
    pub failed: Vec<PathBuf>,
}

/// Records `intellij/workspaceImportState` from instance `generation`. Completion is this
/// notification, not "no `$/progress` left": kotlin-lsp reports "Indexing" every few seconds.
pub(crate) fn record_import_state(server: &Server, generation: u64, params: &Value) {
    let failed = params["folders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|folder| folder["status"] != "SUCCESS")
        .filter_map(|folder| folder["folderUri"].as_str().and_then(crate::uri::uri_to_path))
        .collect();
    server.set_import_state(generation, ImportState { finished: params["phase"] == "FINISHED", failed });
}

/// The Gradle step an `intellij/importLog` line names (`> Task :app:compileKotlin`,
/// `> Configure project :app`), shown as the import task's message.
pub(crate) fn import_step(line: &str) -> Option<&str> {
    let line = line.trim();
    (line.starts_with("> Task :") || line.starts_with("> Configure project ")).then_some(line)
}

/// The warning for an `intellij/importLog` line saying the Gradle daemon ran out of heap
/// (it then spends minutes in GC and the import never finishes). Gradle's own message
/// spans several lines: `The Daemon will expire after the build after running out of JVM
/// heap space.` … `The currently configured max heap space is '4 GiB' and …`; the second
/// one names the heap, so it is the one recognized.
pub(crate) fn gradle_out_of_memory(line: &str) -> Option<String> {
    let heap = line.split_once("currently configured max heap space is '").and_then(|(_, rest)| rest.split_once('\''));
    let oom =
        heap.is_some() || line.contains("java.lang.OutOfMemoryError") || line.contains("GC overhead limit exceeded");
    if !oom {
        return None;
    }
    let configured = heap.map(|(heap, _)| format!(" (configured max heap: {heap})")).unwrap_or_default();
    Some(format!(
        "The Gradle daemon importing the project ran out of memory{configured}, so the import may never finish. Raise -Xmx in org.gradle.jvmargs in gradle.properties, stop the Gradle daemon and restart kotlin-lsp."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{IdeEvent, LanguageId, SharedSink};
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn import_output_lines_that_name_a_gradle_step() {
        assert_eq!(import_step("> Task :app:compileKotlin\n"), Some("> Task :app:compileKotlin"));
        assert_eq!(import_step("> Configure project :lib"), Some("> Configure project :lib"));
        for line in ["", "BUILD SUCCESSFUL in 3s", "> Task", "w: Some warning > Task :x", "> Transform x"] {
            assert_eq!(import_step(line), None, "{line:?}");
        }
    }

    #[test]
    fn gradle_out_of_memory_lines() {
        let heap = "The currently configured max heap space is '4 GiB' and the configured max metaspace is '384 MiB'.";
        assert!(gradle_out_of_memory(heap).unwrap().contains("(configured max heap: 4 GiB)"));
        let oom =
            gradle_out_of_memory("Exception in thread \"x\" java.lang.OutOfMemoryError: Java heap space").unwrap();
        assert!(!oom.contains("configured max heap") && oom.contains("org.gradle.jvmargs"), "{oom}");
        assert!(gradle_out_of_memory("java.lang.OutOfMemoryError: GC overhead limit exceeded").is_some());
        // An unterminated quote names no heap, but is not Gradle's message either.
        assert_eq!(gradle_out_of_memory("currently configured max heap space is '4 GiB"), None);
        for line in [
            "",
            "The Daemon will expire after the build after running out of JVM heap space.",
            "These settings can be adjusted by setting 'org.gradle.jvmargs' in 'gradle.properties'.",
            "> Task :app:compileKotlin",
        ] {
            assert_eq!(gradle_out_of_memory(line), None, "{line:?}");
        }
    }

    #[test]
    fn an_instance_that_was_replaced_does_not_record_its_import() {
        let cfg = toml::from_str("name = \"kotlin-lsp\"\ncommand = \"kotlin-lsp\"").unwrap();
        let server = Server::new(cfg, PathBuf::from("/p"), LanguageId::new("kotlin"));
        let finished = json!({ "phase": "FINISHED", "folders": [
            { "folderUri": "file:///p/", "status": "SUCCESS" },
            { "folderUri": "file:///p/lib/", "status": "FAILED" },
        ]});
        let old = server.begin_start().unwrap();
        record_import_state(&server, old, &json!({ "phase": "IN_PROGRESS", "folders": [] }));
        assert_eq!(*server.import_state.borrow(), Some(ImportState { finished: false, failed: vec![] }));
        record_import_state(&server, old, &finished);
        let done = Some(ImportState { finished: true, failed: vec![PathBuf::from("/p/lib")] });
        assert_eq!(*server.import_state.borrow(), done);

        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        server.begin_stop(&sink, false);
        let new = server.begin_start().unwrap();
        assert_eq!(*server.import_state.borrow(), None);
        // The dying instance's FINISHED arrives after the restart.
        record_import_state(&server, old, &finished);
        assert_eq!(*server.import_state.borrow(), None);
        record_import_state(&server, new, &finished);
        assert_eq!(*server.import_state.borrow(), done);
    }
}
