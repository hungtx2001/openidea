//! Shared jdtls refactoring plumbing: resolving the server target, and turning a
//! `java/getRefactorEdit` / `java/move` answer into a result (warnings to confirm, or the edit).
use super::SERVER;
use crate::types::{ProblemSeverity, RefactoringProblem, ServerRefactored};
use crate::{DocSnap, LspManager, Target};
use ide_core::{DocId, IdeError, IdeResult, Pos};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RefactorEdit {
    edit: Option<lsp_types::WorkspaceEdit>,
    error_message: Option<String>,
    confirmation_token: Option<String>,
}

/// A `java/getRefactorEdit` or `java/move` answer as the result: an error message alone is fatal;
/// with a confirmation token it lists warnings to accept before the edit is computed.
pub(super) fn changed(
    answer: RefactorEdit,
    convert_edit: impl FnOnce(lsp_types::WorkspaceEdit) -> ide_core::WorkspaceEdit,
) -> ServerRefactored {
    let problem = |severity| {
        answer.error_message.as_deref().filter(|m| !m.trim().is_empty()).map(|message| RefactoringProblem {
            severity,
            message: message.trim().to_owned(),
            location: None,
        })
    };
    if let Some(token) = answer.confirmation_token {
        return ServerRefactored {
            problems: problem(ProblemSeverity::Warning).into_iter().collect(),
            edit: None,
            confirmation: Some(token),
        };
    }
    match answer.edit {
        Some(edit) if answer.error_message.is_none() => {
            ServerRefactored { problems: Vec::new(), edit: Some(convert_edit(edit)), confirmation: None }
        }
        _ => ServerRefactored {
            problems: problem(ProblemSeverity::Fatal).into_iter().collect(),
            edit: None,
            confirmation: None,
        },
    }
}

impl LspManager {
    pub(super) fn signature_context(snap: &DocSnap, t: &Target, pos: Pos) -> Value {
        let at = snap.position(t, pos);
        json!({
            "textDocument": { "uri": snap.uri },
            "range": { "start": at, "end": at },
            "context": { "diagnostics": [] },
        })
    }

    pub(super) async fn jdtls_target(&self, doc: DocId, feature: &str) -> IdeResult<(DocSnap, Target)> {
        let (snap, targets) = self.doc_targets(doc, feature, |_| true).await?;
        let t = targets
            .into_iter()
            .find(|t| t.server.name == SERVER)
            .ok_or_else(|| IdeError::unavailable(format!("{feature} needs the Java language server (jdtls)")))?;
        Ok((snap, t))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn answer(v: serde_json::Value) -> RefactorEdit {
        serde_json::from_value(v).unwrap()
    }
    fn no_edit(_: lsp_types::WorkspaceEdit) -> ide_core::WorkspaceEdit {
        ide_core::WorkspaceEdit::default()
    }

    #[test]
    fn errors_are_fatal_and_tokens_ask_for_confirmation() {
        let fatal = changed(answer(json!({ "errorMessage": "Duplicate parameter name" })), no_edit);
        assert_eq!(fatal.problems[0].severity, ProblemSeverity::Fatal);
        assert!(fatal.edit.is_none() && fatal.confirmation.is_none());

        let warn = changed(answer(json!({ "errorMessage": "Overrides a method", "confirmationToken": "t1" })), no_edit);
        assert_eq!(warn.problems[0].severity, ProblemSeverity::Warning);
        assert_eq!(warn.confirmation.as_deref(), Some("t1"));

        let ok = changed(answer(json!({ "edit": { "changes": {} } })), no_edit);
        assert!(ok.problems.is_empty() && ok.edit.is_some());
    }
}
