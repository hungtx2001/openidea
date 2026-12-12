use super::blocking;
mod nearest;

use crate::Host;
use ide_command::command;
use ide_core::error::ErrorKind;
use ide_core::{
    CancellationToken, DocId, IdeError, IdeResult, Location, Pos, Range, RequestId, ServerId, TextEdit, WorkspaceEdit,
};
use ide_lsp::types::*;
use std::path::Path;

/// Select an embedded server only for point requests; formatting and rename keep the host.
async fn position_document(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<DocId> {
    let lsp = host.project(window)?.lsp.clone();
    lsp.refresh_injections(doc).await?;
    Ok(lsp.injected_document(doc, pos))
}

async fn begin_position_request(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<(DocId, ide_core::CancellationToken)> {
    let cancel = host.begin_request(request);
    let target = tokio::select! {
        result = position_document(host, window, doc, pos) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    match target {
        Ok(target) => Ok((target, cancel)),
        Err(e) => {
            host.end_request(request);
            Err(e)
        }
    }
}

async fn prepare_actions(
    project: std::sync::Arc<crate::Project>,
    doc: DocId,
    version: u32,
    mut actions: Vec<CodeAction>,
) -> IdeResult<Vec<CodeAction>> {
    blocking(move || {
        if project.documents.version(doc)? != version {
            return Err(ide_core::IdeError::new(
                ide_core::error::ErrorKind::OutOfSync,
                "document changed while computing code actions; request them again",
            ));
        }
        for action in &mut actions {
            if let Some(edit) = &mut action.edit {
                project.documents.prepare_workspace_edit(edit)?;
            }
        }
        Ok(actions)
    })
    .await
}

#[command(trust = trusted)]
pub async fn lsp_completion(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    trigger: Option<String>,
) -> IdeResult<CompletionList> {
    let mut list = completion_answer(host, window, request, doc, pos, trigger).await?;
    // The relevance order ranks the list client-side; it needs where each candidate is declared,
    // which only the index knows. One lookup for the whole list, not one per candidate.
    nearest::annotate(host, window, doc, pos.line, &mut list.items);
    Ok(list)
}

async fn completion_answer(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    trigger: Option<String>,
) -> IdeResult<CompletionList> {
    let lsp = host.project(window)?.lsp.clone();
    let (target, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let result = lsp.completion(target, pos, trigger, cancel).await;
    host.end_request(request);
    result
}

/// Inline (ghost text) suggestions at `pos`; `automatic` when triggered by typing.
#[command(trust = trusted)]
pub async fn lsp_inline_completion(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    automatic: bool,
) -> IdeResult<Vec<InlineCompletionItem>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.inline_completion(doc, pos, automatic, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_resolve_completion(
    host: &Host,
    window: &str,
    doc: DocId,
    item: CompletionItem,
) -> IdeResult<CompletionItem> {
    host.project(window)?.lsp.resolve_completion(doc, item).await
}

#[command(trust = trusted)]
pub async fn lsp_hover(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<Hover>> {
    let lsp = host.project(window)?.lsp.clone();
    let (target, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let result = lsp.hover(target, pos, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_signature_help(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<Option<SignatureHelp>> {
    let target = position_document(host, window, doc, pos).await?;
    host.project(window)?.lsp.signature_help(target, pos).await
}

/// The XML documentation comment stub for the `///` typed just before `pos` (Roslyn).
#[command(trust = trusted)]
pub async fn lsp_doc_comment_stub(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    tab_size: u32,
    insert_spaces: bool,
) -> IdeResult<Option<TextEdit>> {
    host.project(window)?.lsp.doc_comment_stub(doc, pos, tab_size, insert_spaces).await
}

/// The Flutter Property Editor's arguments of the call at `pos`.
#[command(trust = trusted)]
pub async fn lsp_editable_arguments(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<EditableArguments>> {
    host.project(window)?.lsp.editable_arguments(doc, pos).await
}

/// Sets an argument of the call at `pos`; the edit reaches the document as the server's
/// `workspace/applyEdit`, undoable like any other.
#[command(trust = trusted)]
pub async fn lsp_edit_argument(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    name: String,
    value: Option<ArgumentValue>,
) -> IdeResult<()> {
    host.project(window)?.lsp.edit_argument(doc, pos, name, value).await
}

/// Whether `doc` is a Git revision's blob (a `git-revision:` document).
fn is_revision_document(host: &Host, window: &str, doc: DocId) -> Option<String> {
    let (path, _) = host.project(window).ok()?.documents.identity(doc).ok()?;
    let uri = path.to_string_lossy();
    uri.starts_with("git-revision:").then(|| uri.into_owned())
}

/// The working copy's text of `path`: the open document's (unsaved edits
/// included), else the file on disk.
fn working_text(project: &crate::Project, path: &Path) -> Option<String> {
    project
        .documents
        .text_of(path)
        .or_else(|| std::fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
}

/// One diff of two texts: maps a line of `from` onto `to`. Built once per
/// request and reused for every line it maps, so answering several targets
/// does not re-run the diff per target.
struct LineMap {
    to: Vec<String>,
    ops: Vec<similar::DiffOp>,
}

impl LineMap {
    fn new(from: &str, to: &str) -> Self {
        let from: Vec<String> = from.split_inclusive('\n').map(str::to_owned).collect();
        let to: Vec<String> = to.split_inclusive('\n').map(str::to_owned).collect();
        let ops = similar::capture_diff_slices(similar::Algorithm::Myers, &from, &to);
        Self { to, ops }
    }

    /// The line of `to` that corresponds to 0-based `line` of `from`. A line
    /// that only `from` has lands on the line that replaced it.
    fn map(&self, line: u32) -> u32 {
        let target = line as usize;
        let (mut o, mut n) = (0usize, 0usize);
        for op in &self.ops {
            let (old_len, new_len) = (op.old_range().len(), op.new_range().len());
            if target < o + old_len {
                let offset = target - o;
                let mapped = if op.tag() == similar::DiffTag::Equal {
                    n + offset
                } else {
                    n + offset.min(new_len.saturating_sub(1))
                };
                return mapped.min(self.to.len().saturating_sub(1)) as u32;
            }
            o += old_len;
            n += new_len;
        }
        self.to.len().saturating_sub(1) as u32
    }
}

fn is_ident(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// The identifier containing `pos` in `text`. `pos.col` is a UTF-16 column,
/// the convention the frontend sends (CodeMirror offsets are UTF-16 too).
fn word_at(text: &str, pos: Pos) -> Option<String> {
    let line = text.split_inclusive('\n').nth(pos.line as usize)?;
    let chars: Vec<char> = line.chars().collect();
    let mut units = 0u32;
    let mut caret = chars.len();
    for (i, ch) in chars.iter().enumerate() {
        if units >= pos.col {
            caret = i;
            break;
        }
        units += ch.len_utf16() as u32;
    }
    // The caret may sit on the character right after a word: the word ending
    // there still counts, punctuation does not.
    let mut at = caret;
    if at >= chars.len() || !is_ident(chars[at]) {
        if at == 0 || !is_ident(chars[at - 1]) {
            return None;
        }
        at -= 1;
    }
    let mut start = at;
    while start > 0 && is_ident(chars[start - 1]) {
        start -= 1;
    }
    let mut end = at + 1;
    while end < chars.len() && is_ident(chars[end]) {
        end += 1;
    }
    Some(chars[start..end].iter().collect())
}

/// The UTF-16 column of the whole-identifier occurrence of `word` in `line`
/// nearest to `near`; `None` when the word is not there.
fn identifier_col(line: &str, word: &str, near: u32) -> Option<u32> {
    if word.is_empty() {
        return None;
    }
    let mut best: Option<(u32, u32)> = None;
    let mut from = 0;
    while from < line.len() {
        let Some(rel) = line[from..].find(word) else { break };
        let s = from + rel;
        let e = s + word.len();
        let before = line[..s].chars().next_back();
        let after = line.get(e..).and_then(|t| t.chars().next());
        if before.is_none_or(|c| !is_ident(c)) && after.is_none_or(|c| !is_ident(c)) {
            let col: u32 = line[..s].chars().map(|c| c.len_utf16() as u32).sum();
            if best.is_none_or(|(d, _)| col.abs_diff(near) < d) {
                best = Some((col.abs_diff(near), col));
            }
        }
        // Advance one character: `s + 1` could land inside a multi-byte char.
        from = match line[s..].chars().next() {
            Some(c) => s + c.len_utf8(),
            None => break,
        };
    }
    best.map(|(_, col)| col)
}

/// The editor opens the working copy of every target, while a server answers
/// in the text it holds for that file — its revision's when a diff panel's
/// session swapped it (this click's or another panel's). Each target checks
/// its own file and translates its line through that file's diff; a file the
/// servers hold on the working copy already carries working-copy lines.
fn reconcile_targets(project: &crate::Project, targets: &mut [Location]) {
    for target in targets.iter_mut() {
        let path: &Path = target.path.as_ref();
        if !project.lsp.is_swapped(path) {
            continue;
        }
        let Some((held, working)) = project.lsp.swapped_texts(path) else { continue };
        let map = LineMap::new(&held, &working);
        let line = map.map(target.range.start.line);
        let delta = i64::from(line) - i64::from(target.range.start.line);
        target.range.start.line = line;
        target.range.end.line = (i64::from(target.range.end.line) + delta).max(0) as u32;
    }
}

/// Whether `line` of one side of the diff is byte-identical to the line the
/// other side maps it to: a line both sides share needs no switch of the text
/// the servers analyse to answer for it.
fn shared_line(one: &str, other: &str, line: u32) -> bool {
    fn strip(s: &str) -> &str {
        s.trim_end_matches(&['\n', '\r'][..])
    }
    let Some(a) = one.split_inclusive('\n').nth(line as usize) else { return false };
    let map = LineMap::new(one, other);
    let Some(b) = other.split_inclusive('\n').nth(map.map(line) as usize) else { return false };
    strip(a) == strip(b)
}

/// Navigates inside a Git revision's blob. Exact when the servers already hold
/// the revision's text, or when the gesture is exact (a click, which flips them
/// to it); a hover never flips — it maps its position into whatever text the
/// servers hold, and stays silent where the mapping cannot stand in for a
/// difference word the working copy lacks.
async fn revision_targets(host: &Host, window: &str, uri: &str, pos: Pos, exact: bool) -> IdeResult<Vec<Location>> {
    let project = host.project(window)?;
    let path = crate::ops::vcs::revision_blob_path(uri)?;
    // The pane that sent this request already holds the blob's text as an open
    // document (`is_revision_document` resolved its DocId), so reading it here
    // is free and is exactly the text the pane shows — it moves with the pane's
    // text, with nothing to invalidate. No document, no answer: the pane is
    // what asks, and the pane is a document.
    let Some(head) = project.documents.text_of(std::path::Path::new(uri)).filter(|t| !t.is_empty()) else {
        return Ok(Vec::new());
    };
    // Without a working copy there is nothing to swap and nothing to map onto.
    let Some(working_doc) = project.documents.by_path(&path) else {
        return Ok(Vec::new());
    };
    let working = working_text(&project, &path);

    // A left session is active: the servers hold the revision's text, so hover
    // and click both answer natively (the ensure-swap is a no-op).
    if project.lsp.is_swapped(&path) {
        let mut targets = project.lsp.revision_definition(working_doc, &head, pos).await?;
        reconcile_targets(&project, &mut targets);
        // A click lands the editor on the working copy, so the servers go back
        // with it before anything else is analysed: a held revision poisons
        // the diagnostics of every file that references this one.
        if exact && !targets.is_empty() {
            project.lsp.restore_revision_path(&path, false, None);
        }
        return Ok(targets);
    }

    // The servers hold the working copy. A click flips them only when the
    // clicked line differs from the other side's — that difference is what the
    // working copy cannot answer, and the flip re-analyses the whole file.
    let shared = working.as_deref().is_some_and(|w| shared_line(&head, w, pos.line));
    if exact && !shared {
        let mut targets = project.lsp.revision_definition(working_doc, &head, pos).await?;
        reconcile_targets(&project, &mut targets);
        // The flip exists only to answer this click. With targets in hand the
        // editor leaves the diff for the working copy, so the servers follow
        // it back at once — the same tab would otherwise be analysed against
        // the revision's text it does not show. A query without targets keeps
        // the session for the diff's own hovers.
        if !targets.is_empty() {
            project.lsp.restore_revision_path(&path, false, None);
        }
        return Ok(targets);
    }

    // A hover asks only where both sides share the line: on a differing line
    // the position has no faithful counterpart in the text the servers hold,
    // so the answer could not be used — it asks nothing.
    if !exact && !shared {
        return Ok(Vec::new());
    }

    // A hover, and a click on a line both sides share: answer from the working
    // copy the servers already hold, without flipping anything.
    let Some(working) = working else { return Ok(Vec::new()) };
    if exact {
        // Byte-identical lines: the same column is the same place.
        let mapped_line = LineMap::new(&head, &working).map(pos.line);
        let mut targets = project
            .lsp
            .goto_with(working_doc, Pos { line: mapped_line, col: pos.col }, GotoKind::Definition, false)
            .await?;
        reconcile_targets(&project, &mut targets);
        return Ok(targets);
    }
    let Some(word) = word_at(&head, pos) else { return Ok(Vec::new()) };
    let map = LineMap::new(&head, &working);
    let mapped_line = map.map(pos.line);
    let line = working.split_inclusive('\n').nth(mapped_line as usize).unwrap_or("");
    let Some(col) = identifier_col(line, &word, pos.col) else {
        // The word is not in the working copy's line: a difference the mapping
        // cannot stand in for. The hover stays silent rather than flipping the
        // servers for an unintended gesture.
        return Ok(Vec::new());
    };
    // Answered against the working copy: already working-copy coordinates.
    let mut targets =
        project.lsp.goto_with(working_doc, Pos { line: mapped_line, col }, GotoKind::Definition, false).await?;
    reconcile_targets(&project, &mut targets);
    Ok(targets)
}

/// Answers a hover while the servers hold a revision's text for `path`: the
/// working position maps into that text instead of putting the working copy
/// back mid-query. Each target's line is translated through its own file's
/// diff for display.
async fn mapped_working_goto(project: &crate::Project, doc: DocId, path: &Path, pos: Pos) -> IdeResult<Vec<Location>> {
    let Some((head, working)) = project.lsp.swapped_texts(path) else {
        // The state changed under us (a restore slipped in): a hover may miss.
        return Ok(Vec::new());
    };
    let Some(word) = word_at(&working, pos) else { return Ok(Vec::new()) };
    let map = LineMap::new(&working, &head);
    let mapped_line = map.map(pos.line);
    let line = head.split_inclusive('\n').nth(mapped_line as usize).unwrap_or("");
    let Some(col) = identifier_col(line, &word, pos.col) else {
        // The word is not in the revision's line: a difference the mapping
        // cannot stand in for. The hover stays silent rather than flipping.
        return Ok(Vec::new());
    };
    let mut targets = project.lsp.goto_with(doc, Pos { line: mapped_line, col }, GotoKind::Definition, false).await?;
    reconcile_targets(project, &mut targets);
    Ok(targets)
}

#[command(trust = trusted)]
pub async fn lsp_goto(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    kind: GotoKind,
    exact: Option<bool>,
) -> IdeResult<Vec<Location>> {
    let exact = exact.unwrap_or(false);
    if kind == GotoKind::Definition
        && let Some(uri) = is_revision_document(host, window, doc)
    {
        return revision_targets(host, window, &uri, pos, exact).await;
    }
    let target = position_document(host, window, doc, pos).await?;
    let project = host.project(window)?;
    // The servers hold a revision's text for this working document. A hover
    // answers from that text, its position mapped into it. A click puts the
    // working copy back first: the query and the jump describe the copy it
    // points at, not the text the servers were left holding.
    if kind == GotoKind::Definition
        && let Ok((path, _)) = project.documents.identity(target)
        && project.lsp.is_swapped(&path)
    {
        if exact {
            project.lsp.restore_revision_path(&path, false, None);
        } else {
            return mapped_working_goto(&project, target, &path, pos).await;
        }
    }
    let mut result = project.lsp.goto(target, pos, kind).await;
    // An answer carries the lines of the text the servers hold per file — a
    // target's own file may sit on its revision's side in another panel's
    // session, so every target is reconciled with the text it came from.
    if let Ok(targets) = &mut result {
        reconcile_targets(&project, targets);
    }
    if kind != GotoKind::Definition {
        return result;
    }
    // A Maven placeholder (`@profileActive@` in `application.yml` or `.properties`) navigates to its pom.
    let Some(found) = super::maven_placeholder::definition(host, window, doc, pos).await else {
        return result;
    };
    let in_string = in_string_literal(host, window, doc, pos).await;
    definition_targets(result, vec![found], in_string)
}

async fn in_string_literal(host: &Host, window: &str, doc: DocId, pos: Pos) -> bool {
    let Ok(project) = host.project(window) else { return false };
    blocking(move || {
        let snap = project.documents.text_snapshot(doc)?;
        if snap.large {
            return Ok(false);
        }
        let s = ide_syntax::Snapshot::doc(doc, snap.version, &snap.language, &snap.text);
        Ok(string_at(&project.structure, &s, pos))
    })
    .await
    .unwrap_or(false)
}

fn string_at(structure: &ide_syntax::StructureService, snap: &ide_syntax::Snapshot, pos: Pos) -> bool {
    let cancel = ide_core::CancellationToken::new();
    let Ok(Some(at)) = structure.node_at(snap, Range::new(pos, pos), &cancel) else { return false };
    let stringy = |kind: &str| kind.contains("string") || kind.contains("heredoc") || kind.contains("nowdoc");
    let part = |kind: &str| kind.contains("content") || kind.contains("fragment") || kind.contains("escape");
    stringy(&at.node.kind) || (part(&at.node.kind) && at.ancestors.first().is_some_and(|parent| stringy(&parent.kind)))
}

fn definition_targets(
    server: IdeResult<Vec<Location>>,
    targets: Vec<Location>,
    in_string: bool,
) -> IdeResult<Vec<Location>> {
    if targets.is_empty() {
        return server.map(without_generated_helpers);
    }
    if in_string {
        return Ok(targets);
    }
    let same_place =
        |l: &Location| targets.iter().any(|p| p.path == l.path && p.range.start.line == l.range.start.line);
    let server: Vec<Location> =
        without_generated_helpers(server.unwrap_or_default()).into_iter().filter(|l| !same_place(l)).collect();
    let mut out = targets;
    out.extend(server);
    Ok(out)
}

fn without_generated_helpers(locations: Vec<Location>) -> Vec<Location> {
    let generated = |l: &Location| {
        let path = l.path.to_string_lossy().replace('\\', "/");
        let file = path.rsplit('/').next().unwrap_or(&path);
        file.starts_with("_ide_helper") || file == ".phpstorm.meta.php" || path.contains("/vendor/_laravel_ide")
    };
    if locations.iter().all(generated) {
        return locations;
    }
    locations.into_iter().filter(|l| !generated(l)).collect()
}

/// Where other files import the document's file (Find Usages on a file, a Vue component's
/// usages). Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_file_references(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Vec<Location>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.file_references(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// The header of the document's source file or the source of its header (C, C++,
/// Objective-C) as clangd finds it; `None` without clangd or an answer. Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_switch_source_header(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Option<String>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.switch_source_header(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    Ok(result?.map(|path| path.to_string_lossy().into_owned()))
}

/// The document's Spring bean markers (injection points and bean declarations with their
/// targets); `None` when no server attached to it provides them. Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_spring_bean_markers(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Option<Vec<SpringBeanMarker>>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.spring_bean_markers(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// The document's Spring AOP markers (advised methods with their advices, advice methods with
/// the number of the methods they advise); `None` when no server attached to it provides them.
/// Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_spring_aop_markers(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
) -> IdeResult<Option<Vec<SpringAopMarker>>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.spring_aop_markers(doc, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// The methods an advice at `pos` (its name) advises, fetched lazily when its marker is clicked;
/// `None` when no server attached to the document provides them. Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_spring_aop_advised(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<Vec<SpringAopTarget>>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.spring_aop_advised(doc, pos, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// Go to Source Definition (vtsls): the JavaScript implementation of the symbol at `pos`
/// instead of its `.d.ts`. Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_source_definition(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Vec<Location>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.source_definition(doc, pos, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    result
}

/// Has vtsls open the document's `tsconfig.json` / `jsconfig.json` or the TS Server log.
#[command(trust = trusted)]
pub async fn lsp_open_typescript_file(host: &Host, window: &str, doc: DocId, what: TypeScriptFile) -> IdeResult<()> {
    let lsp = host.project(window)?.lsp.clone();
    lsp.open_typescript_file(doc, what).await
}

/// The files tsserver suggests for vtsls' Move to File code action `command`. Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_move_to_file_targets(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    command: Command,
) -> IdeResult<Vec<ide_core::IpcPath>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = tokio::select! {
        result = lsp.move_to_file_targets(doc, command, cancel.clone()) => result,
        _ = cancel.cancelled() => Err(ide_core::IdeError::cancelled()),
    };
    host.end_request(request);
    Ok(result?.into_iter().map(ide_core::IpcPath::from).collect())
}

/// One `kind` of go-to request at each of `positions` (grouped by the document that answers
/// them), one list per position. Cancel with `cancel_request(request)`.
async fn goto_each(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    kind: GotoKind,
    positions: &[Pos],
) -> IdeResult<Vec<Vec<Location>>> {
    let lsp = host.project(window)?.lsp.clone();
    let (_, cancel) =
        begin_position_request(host, window, request, doc, positions.first().copied().unwrap_or_default()).await?;
    let mut groups = std::collections::BTreeMap::<DocId, Vec<(usize, Pos)>>::new();
    for (index, pos) in positions.iter().copied().enumerate() {
        groups.entry(lsp.injected_document(doc, pos)).or_default().push((index, pos));
    }
    if groups.is_empty() {
        groups.insert(doc, Vec::new());
    }
    let results = futures::future::join_all(groups.into_iter().map(|(target, entries)| {
        let (lsp, cancel) = (lsp.clone(), cancel.clone());
        async move {
            let positions: Vec<_> = entries.iter().map(|(_, p)| *p).collect();
            (entries, lsp.goto_each(kind, target, &positions, cancel).await)
        }
    }))
    .await;
    let mut out = vec![Vec::new(); positions.len()];
    let mut error = None;
    let mut succeeded = false;
    for (entries, result) in results {
        match result {
            Ok(found) => {
                succeeded = true;
                for ((index, _), locations) in entries.into_iter().zip(found) {
                    out[index] = locations;
                }
            }
            Err(e) => {
                error.get_or_insert(e);
            }
        }
    }
    let result = if cancel.is_cancelled() {
        Err(ide_core::IdeError::cancelled())
    } else if succeeded {
        Ok(out)
    } else {
        Err(error.expect("at least one request"))
    };
    host.end_request(request);
    result
}

/// Implementations of the symbols at `positions`, one list per position (the
/// editor's "is implemented / overridden" gutter markers). Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_implementations(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    positions: Vec<Pos>,
) -> IdeResult<Vec<Vec<Location>>> {
    goto_each(host, window, request, doc, GotoKind::Implementation, &positions).await
}

/// Go-to `kind` (declaration, definition) of the symbols at `positions`, one list per position:
/// the editor's "implements" gutter markers for languages without a type hierarchy (Rust).
/// Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_gotos(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    kind: GotoKind,
    positions: Vec<Pos>,
) -> IdeResult<Vec<Vec<Location>>> {
    goto_each(host, window, request, doc, kind, &positions).await
}

/// Refines the implementations `targets` of the method at `pos` to their declarations (Java
/// dependencies' class files point at the start of the class). Cancel with
/// `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_implementation_locations(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    targets: Vec<Location>,
) -> IdeResult<Vec<Location>> {
    let lsp = host.project(window)?.lsp.clone();
    let (_, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let result = lsp.implementation_locations(doc, pos, targets, cancel).await;
    host.end_request(request);
    result
}

/// Go to Implementation of the symbol at `pos`. Implementations found before a
/// slower search for the rest arrive on `on_partial`; the result has them all.
/// Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn lsp_goto_implementation(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    on_partial: super::Channel<Vec<Location>>,
) -> IdeResult<Vec<Location>> {
    // Java: the project's implementations arrive before the dependencies'.
    let lsp = host.project(window)?.lsp.clone();
    let (target, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let result = lsp
        .goto_implementation(target, pos, cancel, &|locs| {
            let _ = on_partial.send(locs);
        })
        .await;
    host.end_request(request);
    result
}

/// Contents of a read-only language-server document, including JDT library
/// classes and disk class files. Cached per project.
#[command(trust = trusted)]
pub async fn lsp_virtual_document(host: &Host, window: &str, uri: String) -> IdeResult<VirtualDocument> {
    if uri.starts_with("git-revision:") {
        return crate::ops::vcs::revision_virtual_document(host, window, &uri, None).await;
    }
    host.project(window)?.lsp.virtual_document(&uri).await
}

const JAVA_SOURCE_ATTACHMENTS_FILE: &str = "java-source-attachments.json";

pub(crate) fn load_java_source_attachments(
    cache_dir: &Path,
) -> std::collections::HashMap<std::path::PathBuf, std::path::PathBuf> {
    let path = cache_dir.join(JAVA_SOURCE_ATTACHMENTS_FILE);
    let Ok(bytes) = std::fs::read(path) else { return Default::default() };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_java_source_attachments(
    cache_dir: &Path,
    attachments: &std::collections::HashMap<std::path::PathBuf, std::path::PathBuf>,
) {
    if std::fs::create_dir_all(cache_dir).is_err() {
        return;
    }
    let Ok(bytes) = serde_json::to_vec_pretty(attachments) else { return };
    let _ = std::fs::write(cache_dir.join(JAVA_SOURCE_ATTACHMENTS_FILE), bytes);
}

async fn download_maven_sources(
    host: &Host,
    project: &std::sync::Arc<crate::project::Project>,
    jar: std::path::PathBuf,
    cancel: &ide_core::CancellationToken,
) -> IdeResult<Option<std::path::PathBuf>> {
    let project = project.clone();
    let cancel = cancel.clone();
    host.blocking(move || {
        let settings = project.settings.effective();
        let repository = ide_sdk::apply::maven_local_repository(&project.root, &settings)
            .or_else(ide_build::maven::default_local_repo)
            .ok_or_else(|| IdeError::unavailable("Maven local repository is unavailable"))?;
        let artifact = ide_build::maven::sources::artifact(&jar, &repository)
            .ok_or_else(|| IdeError::invalid("not an artifact in the Maven local repository"))?;
        let model = super::build::load(&project.root, &project.build_cache_dir(), &settings);
        let maven = model.maven.ok_or_else(|| IdeError::unavailable("no Maven project"))?;
        let owns = |p: &&ide_build::maven::MavenProject| {
            p.dependencies.iter().any(|d| d.group_id == artifact.group && d.artifact_id == artifact.name)
        };
        let mut owner = maven
            .projects
            .iter()
            .find(owns)
            .or_else(|| maven.projects.first())
            .cloned()
            .ok_or_else(|| IdeError::unavailable("no Maven project"))?;
        let profiles = settings.languages.java.maven.profiles(&ide_build::maven_profiles(&project.build_cache_dir()));
        if !profiles.is_empty() {
            owner.options.push(format!("-P{}", profiles.join(",")));
        }
        ide_build::maven::sources::download(&project.root, &owner, &artifact, &repository, &cancel)
    })
    .await
}

#[command(trust = trusted)]
pub async fn lsp_can_download_sources(host: &Host, window: &str, uri: String) -> IdeResult<bool> {
    // Whether this class belongs to the project's Maven local repository.
    let project = host.project(window)?;
    if !project.is_trusted() {
        return Ok(false);
    }
    let jar = match ide_lsp::LspManager::library_archive(&uri) {
        Some(jar) => jar,
        None => match project.lsp.java_source_origin(Path::new(&uri)).await? {
            Some(origin) => match origin.binary_jar() {
                Some(jar) => jar,
                None => return Ok(false),
            },
            None => return Ok(false),
        },
    };
    host.blocking(move || {
        let settings = project.settings.effective();
        let repository = ide_sdk::apply::maven_local_repository(&project.root, &settings)
            .or_else(ide_build::maven::default_local_repo);
        Ok(repository.is_some_and(|repo| ide_build::maven::sources::artifact(&jar, &repo).is_some())
            && ide_build::maven::has_projects(&project.root, &settings.languages.java.maven))
    })
    .await
}

#[command(trust = trusted)]
pub async fn lsp_library_sources(
    host: &Host,
    window: &str,
    request: RequestId,
    uri: String,
    pos: Pos,
    sources: Option<std::path::PathBuf>,
) -> IdeResult<Option<Location>> {
    // Download with the project's Maven configuration, or attach an archive selected by the user.
    host.require_trust(window)?;
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = async {
        if let Some(jar) = ide_lsp::LspManager::library_archive(&uri) {
            let sources = match sources {
                Some(sources) => Some(sources),
                None => download_maven_sources(host, &project, jar, &cancel).await?,
            };
            return match sources {
                Some(sources) => project.lsp.library_source_location(&uri, sources, pos, &cancel).await,
                None => Ok(None),
            };
        }
        let path = Path::new(&uri);
        let jar = project
            .lsp
            .java_source_origin(path)
            .await?
            .and_then(|origin| origin.binary_jar())
            .ok_or_else(|| IdeError::invalid("not a library class"))?;
        let attached = match sources {
            Some(chosen) => project.lsp.java_attach_library_sources(path, Some(chosen), pos, &cancel).await?,
            None => {
                // Attach an already-local sources jar immediately before invoking Maven.
                match project.lsp.java_attach_library_sources(path, None, pos, &cancel).await? {
                    Some(found) => Some(found),
                    None => match download_maven_sources(host, &project, jar, &cancel).await? {
                        Some(downloaded) => {
                            project.lsp.java_attach_library_sources(path, Some(downloaded), pos, &cancel).await?
                        }
                        None => None,
                    },
                }
            }
        };
        if let Some((location, _, _)) = attached {
            let cache_dir = project.build_cache_dir();
            let attachments = project.lsp.java_source_attachments();
            let _ = host
                .blocking(move || {
                    save_java_source_attachments(&cache_dir, &attachments);
                    Ok(())
                })
                .await;
            Ok(Some(location))
        } else {
            Ok(None)
        }
    }
    .await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_resolve_class_file(host: &Host, window: &str, path: std::path::PathBuf) -> IdeResult<String> {
    let archive = ide_vfs::split_archive_path(&path);
    host.project(window)?.lsp.java_class_file(&path, archive, read_internal_class_name(&path)).await
}

/// The archive entry behind a library file in java-analyzer's cache, for selecting it under
/// External Libraries. `None` for other files and servers without the request.
#[command(trust = trusted)]
pub async fn lsp_library_source_origin(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
) -> IdeResult<Option<LibrarySourceOrigin>> {
    host.project(window)?.lsp.java_source_origin(&path).await
}

async fn read_internal_class_name(path: &Path) -> IdeResult<String> {
    let bytes = tokio::fs::read(path).await?;
    ide_build::jbuild::class_file_name(&bytes)
        .ok_or_else(|| IdeError::not_found(format!("invalid class file: {}", path.display())))
}

/// References of the symbol at `pos`. `project_wide` also searches project files
/// outside the language server's analysis scope; bulk scans over many symbols
/// leave it off. Java, `project_wide`: without `libraries`, the dependencies and the JDK
/// are not searched; with it, those found in the sources arrive on `on_partial` before
/// the slower search for the rest, and the result has them all. Cancel with
/// `cancel_request(request)`.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn lsp_references(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    include_declaration: bool,
    project_wide: bool,
    libraries: bool,
    on_partial: super::Channel<References>,
) -> IdeResult<References> {
    // Java: without `libraries`, the dependencies and the JDK are not searched.
    let project = host.project(window)?;
    let lsp = project.lsp.clone();
    let (target, cancel) = begin_position_request(host, window, request, doc, pos).await?;
    let result = async {
        let result = lsp
            .references_streaming(
                target,
                pos,
                include_declaration,
                project_wide,
                libraries,
                cancel.clone(),
                Some(&|refs| {
                    let _ = on_partial.send(refs.clone());
                }),
            )
            .await;
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        result
    }
    .await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_document_highlights(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<Vec<Highlight>> {
    let target = position_document(host, window, doc, pos).await?;
    host.project(window)?.lsp.document_highlights(target, pos).await
}

#[command(trust = trusted)]
pub async fn lsp_workspace_symbols(
    host: &Host,
    window: &str,
    request: RequestId,
    query: String,
) -> IdeResult<Vec<WorkspaceSymbol>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.workspace_symbols(&query, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_code_actions(
    host: &Host,
    window: &str,
    doc: DocId,
    range: Range,
    only: Vec<String>,
) -> IdeResult<Vec<CodeAction>> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let target = position_document(host, window, doc, range.start).await?;
    let range = project.lsp.injected_request_range(target, range);
    let result = project.lsp.code_actions(target, range, only.clone()).await;
    let result = with_ruff_organize_imports(host, window, doc, &only, result, CancellationToken::new()).await;
    prepare_actions(project, doc, version, result?).await
}

const ORGANIZE_IMPORTS: &str = "source.organizeImports";
pub(crate) const RUFF_ORGANIZE_IMPORTS: &str = "source.organizeImports.ruff";

/// `result` and, when organize imports is asked for and no server offers it, Ruff's Optimize
/// Imports for a Python file: for the editor and for the MCP tools alike.
async fn with_ruff_organize_imports(
    host: &Host,
    window: &str,
    doc: DocId,
    only: &[String],
    result: IdeResult<Vec<CodeAction>>,
    cancel: CancellationToken,
) -> IdeResult<Vec<CodeAction>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if !only.iter().any(|k| k == ORGANIZE_IMPORTS) || result.as_ref().is_ok_and(|a| a.iter().any(organizes_imports)) {
        return result;
    }
    // A missing provider permits a fallback. Stale, invalid and cancelled requests must still fail.
    if result.as_ref().is_err_and(|e| !matches!(e.kind, ErrorKind::NotFound | ErrorKind::Unavailable)) {
        return result;
    }
    match ruff_organize_imports(host, window, doc, cancel).await? {
        Some(action) => {
            let mut actions = result.unwrap_or_default();
            actions.push(action);
            Ok(actions)
        }
        None => result,
    }
}

fn organizes_imports(action: &CodeAction) -> bool {
    action.kind.as_deref().is_some_and(|k| k == ORGANIZE_IMPORTS || k.starts_with("source.organizeImports."))
}

/// An action the host builds itself rather than one a language server listed.
const HOST_ACTION: ServerId = ServerId(0);

/// Optimize Imports with Ruff's CLI for a Python file no language server organizes; a missing Ruff
/// is a disabled action that says so. The action carries its edit and is applied as is.
async fn ruff_organize_imports(
    host: &Host,
    window: &str,
    doc: DocId,
    cancel: CancellationToken,
) -> IdeResult<Option<CodeAction>> {
    let (edit, disabled_reason) = match crate::formatter::python_import_edits(host, window, doc, cancel).await {
        Ok(None) => return Ok(None),
        Ok(Some((path, edits))) => {
            let files = vec![ide_core::FileEdit::Edit { path, edits, version: None }];
            (Some(WorkspaceEdit { files, preconditions: Vec::new() }), None)
        }
        Err(e) if matches!(e.data, Some(ide_core::error::ErrorData::Tool { missing: true, .. })) => {
            (None, Some("Install Ruff to optimize imports in Python files".to_owned()))
        }
        Err(e) => return Err(e),
    };
    Ok(Some(CodeAction {
        title: "Optimize Imports (Ruff)".into(),
        diagnostics: Vec::new(),
        original_diagnostics: None,
        kind: Some(RUFF_ORGANIZE_IMPORTS.into()),
        is_preferred: true,
        disabled_reason,
        edit,
        command: None,
        data: None,
        server: HOST_ACTION,
    }))
}

async fn resolve_action(host: &Host, window: &str, doc: DocId, action: CodeAction) -> IdeResult<CodeAction> {
    host.project(window)?.lsp.resolve_code_action(doc, action).await
}

/// Cancellable code actions with the kinds the servers advertise (Refactor This, refactoring availability).
#[command(trust = trusted)]
pub async fn lsp_code_action_query(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    range: Range,
    only: Vec<String>,
) -> IdeResult<CodeActionQuery> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let (target, cancel) = begin_position_request(host, window, request, doc, range.start).await?;
    let range = project.lsp.injected_request_range(target, range);
    let result = async {
        let result = project.lsp.code_action_query(target, range, only.clone(), cancel.clone()).await;
        let (actions, advertised_kinds) = match result {
            Ok(query) => (Ok(query.actions), query.advertised_kinds),
            Err(e) => (Err(e), None),
        };
        let actions = with_ruff_organize_imports(host, window, doc, &only, actions, cancel).await?;
        let actions = prepare_actions(project, doc, version, actions).await?;
        Ok(CodeActionQuery { actions, advertised_kinds })
    }
    .await;
    host.end_request(request);
    result
}

/// Resolves a code action's edit without applying it (intention preview).
#[command(trust = trusted)]
pub async fn lsp_resolve_code_action(
    host: &Host,
    window: &str,
    doc: DocId,
    action: CodeAction,
) -> IdeResult<CodeAction> {
    if action.edit.is_some() {
        return Ok(action);
    }
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let action = resolve_action(host, window, doc, action).await?;
    Ok(prepare_actions(project, doc, version, vec![action]).await?.remove(0))
}

/// Resolves (if needed), applies the edit, then runs the command of a code action.
#[command(trust = trusted)]
pub async fn lsp_apply_code_action(host: &Host, window: &str, doc: DocId, action: CodeAction) -> IdeResult<()> {
    let project = host.project(window)?;
    // A lazy action may carry a follow-up command beside its unresolved edit (vtsls' refactorings).
    let action = if action.edit.is_none() && (action.command.is_none() || action.data.is_some()) {
        let documents = project.documents.clone();
        let version = blocking(move || documents.version(doc)).await?;
        let action = resolve_action(host, window, doc, action).await?;
        prepare_actions(project.clone(), doc, version, vec![action]).await?.remove(0)
    } else {
        action
    };
    if let Some(reason) = &action.disabled_reason {
        return Err(ide_core::IdeError::invalid(reason.clone()));
    }
    if let Some(edit) = &action.edit {
        let documents = project.documents.clone();
        let edit = edit.clone();
        blocking(move || documents.apply_workspace_edit(&edit)).await?;
    }
    if let Some(command) = action.command
        && !(action.edit.is_some() && is_client_follow_up(&project, doc, None, &command).await)
    {
        project.lsp.execute_command(doc, command).await?;
    }
    Ok(())
}

/// A command after a code action's edit that no server provides: what other editors'
/// extensions do once the edit is applied (vtsls' `_typescript.didOrganizeImports`). The edit
/// is the action; there is nothing to run.
async fn is_client_follow_up(
    project: &crate::project::Project,
    doc: DocId,
    server: Option<ide_core::ServerId>,
    command: &Command,
) -> bool {
    let provided = project.lsp.provides_command(doc, server, &command.command).await;
    if !provided {
        tracing::debug!("skipping `{}` after the code action's edit: no server provides it", command.command);
    }
    !provided
}

#[command(trust = trusted)]
pub async fn lsp_prepare_rename(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<Option<Range>> {
    host.project(window)?.lsp.prepare_rename(doc, pos).await
}

/// The Throwable class the caret at `pos` names, for the exception breakpoint intention.
#[command(trust = trusted)]
pub async fn lsp_exception_class_at(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<ExceptionClassRef>> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.exception_class_at(doc, pos, cancel).await;
    host.end_request(request);
    result
}

/// The class at `pos` and the members Pull Members Up / Push Members Down can move.
#[command(trust = trusted)]
pub async fn lsp_hierarchy_members(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    kind: HierarchyRefactoring,
) -> IdeResult<HierarchyMembers> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.hierarchy_members(doc, pos, kind, cancel).await;
    host.end_request(request);
    result
}

/// Checks Pull Members Up / Push Members Down and computes the edit without applying it.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn lsp_hierarchy_refactor(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    kind: HierarchyRefactoring,
    target: Option<String>,
    choices: Vec<HierarchyChoice>,
) -> IdeResult<HierarchyRefactored> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let cancel = host.begin_request(request);
    let result = project.lsp.hierarchy_refactor(doc, pos, kind, target, choices, cancel).await;
    host.end_request(request);
    let mut refactored = result?;
    blocking(move || {
        if project.documents.version(doc)? != version {
            return Err(ide_core::IdeError::new(
                ide_core::error::ErrorKind::OutOfSync,
                "document changed while computing the refactoring; request it again",
            ));
        }
        if let Some(edit) = &mut refactored.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(refactored)
    })
    .await
}

/// What can move at `pos` and where it can go (java-analyzer's `moveInfo`).
#[command(trust = trusted)]
pub async fn lsp_move_info(host: &Host, window: &str, request: RequestId, doc: DocId, pos: Pos) -> IdeResult<MoveInfo> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.java_move_info(doc, pos, cancel).await;
    host.end_request(request);
    result
}

/// Checks the chosen move of `kind` and computes its edit (java-analyzer's `move`).
#[command(trust = trusted)]
pub async fn lsp_move_edit(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    kind: MoveKind,
    destination: MoveChoice,
) -> IdeResult<ServerRefactored> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let cancel = host.begin_request(request);
    let result = project.lsp.java_move_refactor(doc, pos, kind, destination, cancel).await;
    host.end_request(request);
    let mut refactored = result?;
    blocking(move || {
        if project.documents.version(doc)? != version {
            return Err(ide_core::IdeError::new(
                ide_core::error::ErrorKind::OutOfSync,
                "document changed while computing the refactoring; request it again",
            ));
        }
        if let Some(edit) = &mut refactored.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(refactored)
    })
    .await
}

#[command(trust = trusted)]
pub async fn lsp_signature_info(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<MethodSignature> {
    // The signature of the method at `pos`, for Change Signature.
    let project = host.project(window)?;
    let python = project.documents.language(doc)?.as_str() == "python";
    let cancel = host.begin_request(request);
    let result = if python {
        crate::python_signature::signature_info(host, window, doc, pos, cancel).await
    } else {
        project.lsp.change_signature_info(doc, pos, cancel).await
    };
    host.end_request(request);
    result
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn lsp_change_signature(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    signature: MethodSignature,
    delegate: bool,
    confirmation: Option<String>,
) -> IdeResult<ServerRefactored> {
    // Checks changing the method at `pos` to `signature` and computes the edit without applying it.
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let python = project.documents.language(doc)?.as_str() == "python";
    let cancel = host.begin_request(request);
    let result = if python {
        crate::python_signature::change_signature(host, window, doc, pos, signature, confirmation, cancel).await
    } else {
        project.lsp.change_signature(doc, pos, signature, delegate, confirmation, cancel).await
    };
    host.end_request(request);
    let mut changed = result?;
    blocking(move || {
        if project.documents.version(doc)? != version {
            return Err(ide_core::IdeError::new(
                ide_core::error::ErrorKind::OutOfSync,
                "document changed while computing the refactoring; request it again",
            ));
        }
        if let Some(edit) = &mut changed.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(changed)
    })
    .await
}

fn json_argument(args: &str) -> IdeResult<serde_json::Value> {
    serde_json::from_str(args).map_err(|e| IdeError::invalid(format!("invalid refactoring arguments: {e}")))
}

fn json_strings(values: Vec<serde_json::Value>) -> Vec<String> {
    values.iter().map(serde_json::Value::to_string).collect()
}

#[command(trust = trusted)]
pub async fn lsp_java_move_destinations(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    kind: String,
    args: String,
) -> IdeResult<Vec<String>> {
    // Where a Java Move code action of `kind` can go; `args` (JSON) carries the code action's own
    // arguments back unchanged, and each destination comes back as JSON.
    // For Python (`python_move`), the movable names of the module.
    let args = json_argument(&args)?;
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    if project.documents.language(doc)?.as_str() == "python" {
        let found = crate::python_move::symbols(host, window, doc, args, cancel).await;
        host.end_request(request);
        return found.map(json_strings);
    }
    let result = project.lsp.java_move_destinations(doc, kind, args, cancel).await;
    host.end_request(request);
    result.map(json_strings)
}

#[command(trust = trusted)]
pub async fn lsp_java_source_types(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    project_name: Option<String>,
) -> IdeResult<Vec<String>> {
    // The project's Java source types, for moving a member or type into a class.
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.java_source_types(doc, project_name, cancel).await;
    host.end_request(request);
    result.map(json_strings)
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn lsp_java_move(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    kind: String,
    args: String,
    confirmation: Option<String>,
) -> IdeResult<ServerRefactored> {
    // Checks a Java move and computes its edit without applying it.
    let args = json_argument(&args)?;
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = if project.documents.language(doc)?.as_str() == "python" {
        crate::python_move::move_symbols(host, window, doc, args, confirmation, cancel).await
    } else {
        project.lsp.java_move(doc, kind, args, confirmation, cancel).await
    };
    host.end_request(request);
    let mut moved = result?;
    blocking(move || {
        if let Some(edit) = &mut moved.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(moved)
    })
    .await
}

#[command(trust = trusted)]
pub async fn lsp_extract_interface_info(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
) -> IdeResult<ExtractInterfaceInfo> {
    // The Java class to extract an interface from: its members and the packages for the interface.
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.extract_interface_info(doc, pos, cancel).await;
    host.end_request(request);
    result
}

#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn lsp_extract_interface(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    members: Vec<String>,
    name: String,
    destination: String,
    confirmation: Option<String>,
) -> IdeResult<ServerRefactored> {
    // Checks extracting a Java interface and computes its edit without applying it; `destination`
    // is one of the info's packages.
    let destination = json_argument(&destination)?;
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = project.lsp.extract_interface(doc, pos, members, name, destination, confirmation, cancel).await;
    host.end_request(request);
    let mut extracted = result?;
    blocking(move || {
        if let Some(edit) = &mut extracted.edit {
            project.documents.prepare_workspace_edit(edit)?;
        }
        Ok(extracted)
    })
    .await
}

/// Computes the rename edit without applying it, so the UI can preview conflicts.
#[command(trust = trusted)]
pub async fn lsp_rename(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    new_name: String,
) -> IdeResult<Renamed> {
    let project = host.project(window)?;
    let documents = project.documents.clone();
    let version = blocking(move || documents.version(doc)).await?;
    let cancel = host.begin_request(request);
    let result = async {
        let mut renamed = project.lsp.rename(doc, pos, new_name.clone(), cancel.clone()).await?;
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        blocking(move || {
            if project.documents.version(doc)? != version {
                return Err(ide_core::IdeError::new(
                    ErrorKind::OutOfSync,
                    "document changed while computing rename; request it again",
                ));
            }
            project.documents.prepare_workspace_edit(&mut renamed.edit)?;
            if cancel.is_cancelled() {
                return Err(ide_core::IdeError::cancelled());
            }
            Ok(renamed)
        })
        .await
    }
    .await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_format(
    host: &Host,
    window: &str,
    doc: DocId,
    range: Option<Range>,
    options: FormatOptions,
) -> IdeResult<Vec<TextEdit>> {
    crate::formatter::format(host, window, doc, range, options).await
}

#[command(trust = trusted)]
pub async fn lsp_format_text(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    options: FormatOptions,
) -> IdeResult<Vec<TextEdit>> {
    crate::formatter::format_text(host, window, path, text, options).await
}

/// Apply Ruff's safe lint fixes (`ruff check --fix-only`) to the current unsaved Python document.
#[command(trust = trusted)]
pub async fn ruff_fix(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<TextEdit>> {
    crate::formatter::ruff_fix(host, window, doc).await
}

/// Apply Ruff's safe lint fixes to a Python text snapshot without writing the file.
#[command(trust = trusted)]
pub async fn ruff_fix_text(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
) -> IdeResult<Vec<TextEdit>> {
    crate::formatter::ruff_fix_text(host, window, path, text).await
}

#[command(trust = trusted)]
pub async fn lsp_source_action_text(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    kind: String,
    request: RequestId,
) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(IdeError::invalid("a text snapshot requires a file path"));
    }
    if text.len() as u64 > project.documents.max_code_insight_bytes() {
        return Ok(Vec::new());
    }
    let language = project.documents.language_of(&path, text.lines().next()).language;
    let cancel = host.begin_project_read_request(window, request);
    let result = project.lsp.source_action_text(&path, &language, &text, &kind, &cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_snapshot_diagnostics(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    request: RequestId,
) -> IdeResult<Vec<ide_core::Diagnostic>> {
    let project = host.project(window)?;
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(IdeError::invalid("a text snapshot requires a file path"));
    }
    if text.len() as u64 > project.documents.max_code_insight_bytes() {
        return Ok(Vec::new());
    }
    let language = project.documents.language_of(&path, text.lines().next()).language;
    let cancel = host.begin_project_read_request(window, request);
    let result = project.lsp.snapshot_diagnostics(&path, &language, &text, &cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_snapshot_completion(
    host: &Host,
    window: &str,
    path: std::path::PathBuf,
    text: String,
    pos: Pos,
    request: RequestId,
) -> IdeResult<Vec<CompletionItem>> {
    let project = host.project(window)?;
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(IdeError::invalid("a text snapshot requires a file path"));
    }
    if text.len() as u64 > project.documents.max_code_insight_bytes() {
        return Ok(Vec::new());
    }
    let language = project.documents.language_of(&path, text.lines().next()).language;
    let cancel = host.begin_project_read_request(window, request);
    let result = project.lsp.snapshot_completion(&path, &language, &text, pos, &cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_inlay_hints(host: &Host, window: &str, doc: DocId, range: Range) -> IdeResult<Vec<InlayHint>> {
    host.project(window)?.lsp.inlay_hints(doc, range).await
}

/// Puts the working copy back on `path`'s servers when a revision pane goes away, so the pane's session never outlives it (a file nobody else has open closes with the pane and needs no restore).
#[command(trust = trusted)]
pub fn lsp_restore_revision(host: &Host, window: &str, path: String) -> IdeResult<bool> {
    let project = host.project(window)?;
    Ok(project.lsp.restore_revision_path(std::path::Path::new(&path), false, None))
}

#[command(trust = trusted)]
pub async fn lsp_semantic_tokens(host: &Host, window: &str, doc: DocId) -> IdeResult<Option<SemanticTokens>> {
    // A revision pane's colours would need the server's revision token request;
    // until it exists, no tokens is the honest answer (not an error).
    if is_revision_document(host, window, doc).is_some() {
        return Ok(None);
    }
    host.project(window)?.lsp.semantic_tokens(doc).await
}

#[command(trust = trusted)]
pub async fn lsp_code_lens(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<CodeLens>> {
    host.project(window)?.lsp.code_lens(doc).await
}

/// Links in a document (`href`s, Markdown links, `#include`s…) from its language servers.
#[command(trust = trusted)]
pub async fn lsp_document_links(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<DocumentLink>> {
    host.project(window)?.lsp.document_links(doc).await
}

/// Colors in a document from its language servers (Tailwind classes, CSS values…).
#[command(trust = trusted)]
pub async fn lsp_document_colors(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<DocumentColor>> {
    host.project(window)?.lsp.document_colors(doc).await
}

/// How the server that reported `color` writes it with new components.
#[command(trust = trusted)]
pub async fn lsp_color_presentations(
    host: &Host,
    window: &str,
    doc: DocId,
    color: DocumentColor,
) -> IdeResult<Vec<ColorPresentation>> {
    host.project(window)?.lsp.color_presentations(doc, color).await
}

#[command(trust = trusted)]
pub async fn lsp_call_hierarchy(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    direction: HierarchyDirection,
) -> IdeResult<CallHierarchy> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.call_hierarchy(doc, pos, direction, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_type_hierarchy(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    direction: HierarchyDirection,
) -> IdeResult<Vec<HierarchyItem>> {
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.type_hierarchy(doc, pos, direction, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_prepare_type_hierarchy(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
) -> IdeResult<Option<HierarchyItem>> {
    host.project(window)?.lsp.prepare_type_hierarchy(doc, pos).await
}

#[command(trust = always)]
pub fn lsp_servers(host: &Host, window: &str) -> IdeResult<Vec<ServerInfo>> {
    Ok(host.project(window)?.lsp.servers())
}

#[command(trust = always)]
pub fn lsp_document_servers(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<ServerId>> {
    Ok(host.project(window)?.lsp.document_servers(doc))
}

/// Answers a server's `window/showMessageRequest` question (`null`: dismissed). It runs where the
/// language server runs: the question waits in that process, a remote project's server included.
#[command(trust = trusted)]
pub fn lsp_message_request_answer(id: u32, choice: Option<String>) -> IdeResult<()> {
    ide_lsp::answer_message_request(id, choice);
    Ok(())
}

/// Re-emits the language servers' current diagnostics (the UI loaded after they arrived).
#[command(trust = always)]
pub fn lsp_resend_diagnostics(host: &Host, window: &str) -> IdeResult<()> {
    host.project(window)?.lsp.resend_diagnostics();
    Ok(())
}

#[command(trust = trusted)]
pub async fn lsp_restart(host: &Host, window: &str, server: ServerId) -> IdeResult<()> {
    let project = host.project(window)?;
    let java = project.lsp.servers().iter().any(|s| s.id == server && s.name == "jdtls");
    project.lsp.restart(server).await?;
    if java && let Some(bridge) = &project.kotlin_bridge {
        bridge.schedule();
    }
    Ok(())
}

/// Stops a language server; it starts again when a file it serves is opened.
#[command(trust = trusted)]
pub async fn lsp_stop(host: &Host, window: &str, server: ServerId) -> IdeResult<()> {
    host.project(window)?.lsp.stop(server).await
}

/// Restarts the language servers named `name` in every open project, so a tool installed or
/// updated from one window is what all of them run (not only that window's project).
pub async fn lsp_restart_named(host: &Host, name: &str) -> IdeResult<()> {
    for project in host.projects() {
        let ids: Vec<ServerId> = project.lsp.servers().into_iter().filter(|s| s.name == name).map(|s| s.id).collect();
        if ids.is_empty() {
            continue;
        }
        for id in ids {
            if let Err(e) = project.lsp.restart(id).await {
                tracing::warn!(server = name, root = %project.root.display(), "restart after a tool update: {e}");
            }
        }
        if name == "jdtls"
            && let Some(bridge) = &project.kotlin_bridge
        {
            bridge.schedule();
        }
    }
    Ok(())
}

/// Applies a (previewed) workspace edit, e.g. after rename confirmation.
#[command(trust = always)]
pub async fn apply_workspace_edit(host: &Host, window: &str, edit: WorkspaceEdit) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        record_before_multi_file_edit(&project, &edit);
        project.documents.apply_workspace_edit(&edit)
    })
    .await
}

/// [`apply_workspace_edit`] for the MCP server's tools: undoable the same way, but the UI does
/// not announce it as a refactoring.
pub async fn apply_agent_workspace_edit(host: &Host, window: &str, edit: WorkspaceEdit) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        record_before_multi_file_edit(&project, &edit);
        project.documents.apply_agent_workspace_edit(&edit)
    })
    .await
}

/// Multi-file edits leave a Local History point to go back to.
fn record_before_multi_file_edit(project: &crate::Project, edit: &WorkspaceEdit) {
    let paths: Vec<&std::path::Path> = edit
        .files
        .iter()
        .filter_map(|f| match f {
            ide_core::FileEdit::Edit { path, .. } => Some(&**path),
            _ => None,
        })
        .collect();
    if edit.files.len() > 1 {
        project.record_before_refactoring(&paths, "Apply changes");
    }
}

#[command(trust = always)]
pub async fn prepare_workspace_edit(host: &Host, window: &str, mut edit: WorkspaceEdit) -> IdeResult<WorkspaceEdit> {
    let project = host.project(window)?;
    blocking(move || {
        project.documents.prepare_workspace_edit(&mut edit)?;
        Ok(edit)
    })
    .await
}

#[command(trust = always)]
pub async fn undo_workspace_edit(host: &Host, window: &str, id: u32) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || project.documents.undo_workspace_edit(id)).await
}

#[command(trust = always)]
pub async fn redo_workspace_edit(host: &Host, window: &str, id: u32) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || project.documents.redo_workspace_edit(id)).await
}

/// Runs a server command (`workspace/executeCommand`), e.g. a completion item's
/// follow-up command. Edits the server requests arrive via `workspace/applyEdit`.
#[command(trust = trusted)]
pub async fn lsp_execute_command(host: &Host, window: &str, doc: DocId, command: Command) -> IdeResult<()> {
    host.project(window)?.lsp.execute_command(doc, command).await
}

#[command(trust = trusted)]
pub async fn lsp_resolve_command(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    server: ServerId,
    command: Command,
    answers: Vec<FormAnswer>,
) -> IdeResult<Option<CommandForm>> {
    // Resolves an interactive command without applying edits or executing it.
    let lsp = host.project(window)?.lsp.clone();
    let cancel = host.begin_request(request);
    let result = lsp.resolve_command(doc, server, command, answers, cancel).await;
    host.end_request(request);
    result
}

#[command(trust = trusted)]
pub async fn lsp_execute_code_action(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    action: CodeAction,
    answers: Vec<FormAnswer>,
) -> IdeResult<Vec<ide_core::IpcPath>> {
    // Applies an explicitly invoked action after the interactive answers have been validated.
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let result = async {
        if cancel.is_cancelled() {
            return Err(ide_core::IdeError::cancelled());
        }
        let edited = action.edit.is_some();
        if let Some(edit) = action.edit {
            let documents = project.documents.clone();
            tokio::task::spawn_blocking(move || documents.apply_workspace_edit(&edit))
                .await
                .map_err(|e| ide_core::IdeError::internal(e.to_string()))??;
        }
        match action.command {
            Some(command) if edited && is_client_follow_up(&project, doc, Some(action.server), &command).await => {
                Ok(Vec::new())
            }
            Some(command) => project
                .lsp
                .execute_action_command(doc, action.server, command, answers, cancel)
                .await
                .map(|paths| paths.into_iter().map(ide_core::IpcPath::from).collect()),
            None => Ok(Vec::new()),
        }
    }
    .await;
    host.end_request(request);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn disk_class_name_comes_from_bytecode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("moved.class");
        // Class header, UTF-8 and Class constants, then access_flags and this_class.
        let bytes = b"\xca\xfe\xba\xbe\0\0\0\x3d\0\x03\x01\0\x0d\x70/Outer$Inner\x07\0\x01\0\x21\0\x02";
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(read_internal_class_name(&path).await.unwrap(), "p/Outer$Inner");
        std::fs::write(&path, b"invalid").unwrap();
        assert_eq!(read_internal_class_name(&path).await.unwrap_err().kind, ErrorKind::NotFound);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn python_optimize_imports_without_a_server_runs_ruff_on_the_unsaved_text() {
        use super::*;
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let file = root.join("main.py");
        std::fs::write(&file, "import os\n").unwrap();
        std::fs::write(root.join("notes.txt"), "import sys\n").unwrap();
        // A stand-in Ruff that checks its arguments and removes the unused import.
        let ruff = base.join("ruff");
        std::fs::write(
            &ruff,
            "#!/bin/sh\n[ \"$1 $2 $3 $4 $5\" = \"check --extend-select I --fixable I,F401\" ] || exit 2\nsed '/^import sys$/d'\n",
        )
        .unwrap();
        std::fs::set_permissions(&ruff, std::fs::Permissions::from_mode(0o755)).unwrap();
        let host = crate::Host::new(crate::HostConfig {
            config_dir: base.join("config"),
            data_dir: base.join("data"),
            local_data_dir: base.join("local"),
            languages: std::sync::Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
            syntax: std::sync::Arc::default(),
            sink_for: Box::new(|_| std::sync::Arc::new(|_| {})),
            owner: |w| w,
            runtime: tokio::runtime::Handle::current(),
            project_environment: false,
        });
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        project
            .settings
            .set(
                ide_workspace::settings::SettingsScope::Project,
                "languages.ruff.path",
                ruff.to_string_lossy().into_owned().into(),
            )
            .unwrap();
        let doc = project.documents.open(&file).unwrap().id;
        project
            .documents
            .apply_edits(
                doc,
                &[TextEdit { range: Range::new(Pos::default(), Pos::default()), new_text: "import sys\n".into() }],
            )
            .unwrap();
        let cancel = CancellationToken::new();
        let only = [ORGANIZE_IMPORTS.to_owned()];
        // A server that offers organize imports keeps the request to itself.
        let server = CodeAction { kind: Some(ORGANIZE_IMPORTS.into()), ..action_stub() };
        let kept =
            with_ruff_organize_imports(&host, "main", doc, &only, Ok(vec![server]), cancel.clone()).await.unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].server, ServerId(7));
        // No server: the Ruff action, for the editor and the MCP tools alike.
        let no_server = Err(ide_core::IdeError::unavailable("no server"));
        let mut actions =
            with_ruff_organize_imports(&host, "main", doc, &only, no_server, cancel.clone()).await.unwrap();
        assert_eq!(actions.len(), 1);
        let action = actions.remove(0);
        assert_eq!(action.kind.as_deref(), Some("source.organizeImports.ruff"));
        assert!(organizes_imports(&action) && action.disabled_reason.is_none());
        let Some(ide_core::FileEdit::Edit { edits, .. }) = action.edit.unwrap().files.into_iter().next() else {
            panic!("no edit")
        };
        // "import sys\nimport os\n" loses "sys\nimport " and keeps "import os\n".
        assert_eq!(edits, [TextEdit { range: Range::new(Pos::new(0, 7), Pos::new(1, 7)), new_text: String::new() }]);
        assert_eq!(std::fs::read_to_string(file).unwrap(), "import os\n");
        let imports_only = root.join("imports_only.py");
        std::fs::write(&imports_only, "import sys\n").unwrap();
        let imports_only = project.documents.open(&imports_only).unwrap().id;
        let (_, edits) =
            crate::formatter::python_import_edits(&host, "main", imports_only, cancel.clone()).await.unwrap().unwrap();
        assert_eq!(edits, [TextEdit { range: Range::new(Pos::default(), Pos::new(1, 0)), new_text: String::new() }]);
        let text = project.documents.open(&root.join("notes.txt")).unwrap().id;
        assert!(ruff_organize_imports(&host, "main", text, cancel.clone()).await.unwrap().is_none());
        assert!(
            with_ruff_organize_imports(&host, "main", doc, &[], Ok(Vec::new()), cancel.clone())
                .await
                .unwrap()
                .is_empty()
        );
        for kind in [ErrorKind::Cancelled, ErrorKind::OutOfSync, ErrorKind::InvalidInput] {
            let error = IdeError::new(kind, "must propagate");
            let result = with_ruff_organize_imports(&host, "main", doc, &only, Err(error), cancel.clone()).await;
            assert_eq!(result.unwrap_err().kind, kind);
        }
        cancel.cancel();
        let result = with_ruff_organize_imports(&host, "main", doc, &only, Ok(Vec::new()), cancel).await;
        assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    }

    #[cfg(unix)]
    fn action_stub() -> CodeAction {
        CodeAction {
            title: String::new(),
            diagnostics: Vec::new(),
            original_diagnostics: None,
            kind: None,
            is_preferred: false,
            disabled_reason: None,
            edit: None,
            command: None,
            data: None,
            server: ServerId(7),
        }
    }
}

#[cfg(test)]
mod revision_tests {
    #[test]
    fn revision_lines_map_to_the_working_copy() {
        let head = "a\nb\nc\nd\ne\n";
        let working = "a\nb\nX\nY\nc\nD1\nD2\ne\n";
        let map = super::LineMap::new(head, working);
        assert_eq!(map.map(0), 0);
        assert_eq!(map.map(1), 1);
        assert_eq!(map.map(2), 4);
        assert_eq!(map.map(3), 5);
        assert_eq!(map.map(4), 7);
    }

    #[test]
    fn unchanged_files_keep_their_lines() {
        let text = "a\nb\nc\n";
        assert_eq!(super::LineMap::new(text, text).map(2), 2);
    }

    #[test]
    fn word_at_reads_the_identifier_around_the_caret() {
        let text = "let alpha = beta;\n";
        assert_eq!(super::word_at(text, super::Pos::new(0, 4)), Some("alpha".into()));
        assert_eq!(super::word_at(text, super::Pos::new(0, 6)), Some("alpha".into()));
        // The caret right after the word still belongs to it.
        assert_eq!(super::word_at(text, super::Pos::new(0, 9)), Some("alpha".into()));
        // On the separator: no word.
        assert_eq!(super::word_at(text, super::Pos::new(0, 10)), None);
        assert_eq!(super::word_at(text, super::Pos::new(3, 0)), None);
    }

    #[test]
    fn identifier_col_picks_the_whole_identifier_nearest_the_caret() {
        assert_eq!(super::identifier_col("foo.bar foo", "foo", 8), Some(8));
        assert_eq!(super::identifier_col("foo.bar foo", "foo", 0), Some(0));
        assert_eq!(super::identifier_col("foo.bar foo", "baz", 0), None);
        // A substring inside a longer identifier is not a whole identifier.
        assert_eq!(super::identifier_col("xfoox", "foo", 1), None);
    }

    #[test]
    fn line_map_lands_deleted_lines_on_their_replacement() {
        let map = super::LineMap::new("a\nb\nc\n", "a\nc\n");
        assert_eq!(map.map(0), 0);
        assert_eq!(map.map(1), 1);
        assert_eq!(map.map(2), 1);
    }

    #[test]
    fn shared_lines_need_no_switch() {
        let head = "a\nb\nc\n";
        assert!(super::shared_line(head, "a\nb\nc\n", 1));
        // A line ending differs, not the line.
        assert!(super::shared_line("a\r\nb\r\n", "a\nb\n", 0));
        // Both sides changed the line differently.
        assert!(!super::shared_line(head, "a\nb\nc2\n", 2));
        // The line the other side maps it to carries different bytes.
        assert!(!super::shared_line(head, "a\nc\n", 1));
        // Beyond either end: not shared — the switch is the safe answer.
        assert!(!super::shared_line(head, "a\nb\n", 9));
    }
}

ide_command::domain!(
    lsp:
    apply_workspace_edit,
    lsp_apply_code_action,
    lsp_call_hierarchy,
    lsp_can_download_sources,
    lsp_change_signature,
    lsp_code_action_query,
    lsp_code_actions,
    lsp_code_lens,
    lsp_color_presentations,
    lsp_completion,
    lsp_document_colors,
    lsp_document_highlights,
    lsp_edit_argument,
    lsp_doc_comment_stub,
    lsp_editable_arguments,
    lsp_document_links,
    lsp_exception_class_at,
    lsp_execute_code_action,
    lsp_execute_command,
    lsp_extract_interface,
    lsp_extract_interface_info,
    lsp_format,
    lsp_format_text,
    ruff_fix,
    ruff_fix_text,
    lsp_snapshot_completion,
    lsp_snapshot_diagnostics,
    lsp_source_action_text,
    lsp_goto,
    lsp_goto_implementation,
    lsp_gotos,
    lsp_hierarchy_members,
    lsp_hierarchy_refactor,
    lsp_move_info,
    lsp_move_edit,
    lsp_hover,
    lsp_implementation_locations,
    lsp_file_references,
    lsp_spring_bean_markers,
    lsp_spring_aop_markers,
    lsp_spring_aop_advised,
    lsp_switch_source_header,
    lsp_source_definition,
    lsp_open_typescript_file,
    lsp_move_to_file_targets,
    lsp_implementations,
    lsp_inlay_hints,
    lsp_inline_completion,
    lsp_java_move,
    lsp_java_move_destinations,
    lsp_java_source_types,
    lsp_library_source_origin,
    lsp_library_sources,
    lsp_message_request_answer,
    lsp_prepare_rename,
    lsp_prepare_type_hierarchy,
    lsp_references,
    lsp_rename,
    lsp_resend_diagnostics,
    lsp_resolve_class_file,
    lsp_resolve_code_action,
    lsp_resolve_command,
    lsp_resolve_completion,
    lsp_restart,
    lsp_restore_revision,
    lsp_stop,
    lsp_semantic_tokens,
    lsp_servers,
    lsp_document_servers,
    lsp_signature_help,
    lsp_signature_info,
    lsp_type_hierarchy,
    lsp_virtual_document,
    lsp_workspace_symbols,
    prepare_workspace_edit,
    redo_workspace_edit,
    undo_workspace_edit,
);
