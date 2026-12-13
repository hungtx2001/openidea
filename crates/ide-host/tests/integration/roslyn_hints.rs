//! C# parameter info (#7678) with the bundled settings, against the real `dotnet` and the Roslyn
//! language server, installed as Settings does (network). Ignored by default:
//! `cargo test -p ide-host --test roslyn_hints -- --ignored`; skipped without a .NET SDK.

use crate::common;

use ide_core::{DocId, Pos};
use ide_host::{Host, HostConfig, ops};
use ide_lsp::types::SignatureHelp;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const WINDOW: &str = "main";

/// Code being typed: where parameter info is asked for.
const CALLS: &str = r#"public record Point(int X, int Y);
public static class Ext { public static string Repeat(this string s, int count) => s; }
public class Grid { public int this[int row, int column] => row; }

public class Calls
{
    static int Add(int first, int second) => first + second;
    static int Add(int first, int second, int third) => first;
    static void Take(int a, int n) { }
    static void Log(string format, params object[] args) { }
    static void Opt(int width, int height = 2, bool visible = true) { }
    static T Echo<T>(T value) => value;
    static void Origin(Point point) { }
    static void Map(System.Func<int, int> map, int e) { }

    public void Run(int total)
    {
        Add(1, );
        Add(1, 2, );
        Take(1, );
        Add(Add(1, total), 3);
        Add($"{Add(1, 2)},)".Length, 4);
        Add(
            total,
            );
        var 名前 = "日本語😀"; Add(名前.Length, 5);
        Log("f", 6, 7);
        Opt(visible: true, width: 8);
        "x".Repeat(9);
        Echo<int>(10);
        new Point(11, 12);
        Origin(new(13, 14));
        new Grid()[15, 16].ToString();
        Map(x => x, 17);
    }
}
"#;

fn has_dotnet() -> bool {
    Command::new("dotnet").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// Installs a server as Settings does and puts it on `PATH` as the app does at startup. This
/// binary has one test, so nothing else reads the environment meanwhile.
fn install(data: &Path, server: &str) {
    let languages = ide_language::LanguageRegistry::load(None).unwrap().all();
    ide_tools::Tools::new(data).install(server, &languages, &Default::default(), &|_| {}).unwrap();
    ide_tools::extend_process_path(data);
}

/// A host with the project in `root` open.
async fn open(root: &Path, base: &Path) -> Arc<Host> {
    let host = Arc::new(Host::new(HostConfig { ..common::host_config(base) }));
    host.set_project_trust(root, true, false).await.unwrap();
    host.open_project(WINDOW, root).unwrap();
    host
}

async fn document(host: &Arc<Host>, root: &Path, file: &str) -> DocId {
    ops::doc::doc_open(host, WINDOW, root.join(file)).await.unwrap().id
}

/// Parameter info with the caret at the `|` of `marked`, a piece of one line of `CALLS`:
/// the number of overloads, the marked one's label and the parameter it bolds.
async fn parameter_info(host: &Host, doc: DocId, marked: &str) -> Option<(usize, String, u32, String)> {
    let (before, after) = marked.split_once('|').unwrap();
    let needle = format!("{before}{after}");
    let (number, line) = CALLS.lines().enumerate().find(|(_, l)| l.contains(&needle)).expect(marked);
    let col = line[..line.find(&needle).unwrap() + before.len()].encode_utf16().count();
    let help: Option<SignatureHelp> =
        ops::lsp::lsp_signature_help(host, WINDOW, doc, Pos::new(number as u32, col as u32)).await.unwrap();
    help.map(|help| {
        let signature = &help.signatures[help.active_signature as usize];
        let units: Vec<u16> = signature.label.encode_utf16().collect();
        let bold = signature
            .parameters
            .get(help.active_parameter as usize)
            .map_or_else(String::new, |&(a, b)| String::from_utf16(&units[a as usize..b as usize]).unwrap());
        (help.signatures.len(), signature.label.clone(), help.active_parameter, bold)
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "installs roslyn-language-server and needs the .NET SDK"]
async fn csharp_parameter_info() {
    if !has_dotnet() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let root = base.join("app");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join("App.csproj"),
        "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework>\
         <Nullable>enable</Nullable></PropertyGroup></Project>\n",
    )
    .unwrap();
    std::fs::write(root.join("Calls.cs"), CALLS).unwrap();
    let restore = Command::new("dotnet").arg("restore").current_dir(&root).output().unwrap();
    assert!(restore.status.success(), "{}", String::from_utf8_lossy(&restore.stdout));
    let tools = base.join("tools");

    install(&tools, "roslyn-language-server");
    let host = open(&root, &base.join("calls")).await;
    let doc = document(&host, &root, "Calls.cs").await;
    let start = Instant::now();
    while parameter_info(&host, doc, "Take(1, |)").await.is_none() {
        assert!(start.elapsed() < Duration::from_secs(180), "no parameter info");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    let two = "int Calls.Add(int first, int second)";
    let three = "int Calls.Add(int first, int second, int third)";
    let log = "void Calls.Log(string format, params object[] args)";
    let opt = "void Calls.Opt(int width, int height = 2, bool visible = true)";
    // (caret, overloads, marked signature, active parameter, bolded text)
    let cases = [
        ("Add(|1, );", 2, two, 0, "first"),
        ("Add(1, |);", 2, two, 1, "second"),
        // A third argument marks the overload that takes it.
        ("Add(1, 2, |);", 2, three, 2, "third"),
        // `n` is also a letter in front of the parameter list.
        ("Take(1, |);", 1, "void Calls.Take(int a, int n)", 1, "n"),
        ("Add(Add(1, |total), 3);", 2, two, 1, "second"),
        ("Add(Add(1, total), |3);", 2, two, 1, "second"),
        (r#"Length, |4);"#, 2, two, 1, "second"),
        ("            |);", 2, two, 1, "second"),
        ("Add(名前.Length, |5);", 2, two, 1, "second"),
        (r#"Log("f", |6, 7);"#, 1, log, 1, "args"),
        // Past the `params` array the count goes on; the popup keeps `args` bold (signature.ts).
        (r#"Log("f", 6, |7);"#, 1, log, 2, ""),
        ("visible: |true", 1, opt, 2, "visible"),
        ("width: |8", 1, opt, 0, "width"),
        (r#""x".Repeat(|9)"#, 1, "(extension) string string.Repeat(int count)", 0, "count"),
        ("Echo<int>(|10)", 1, "int Calls.Echo<int>(int value)", 0, "value"),
        ("new Point(11, |12)", 1, "Point(int X, int Y)", 1, "Y"),
        ("new(13, |14)", 1, "Point(int X, int Y)", 1, "Y"),
        ("[15, |16]", 1, "int Grid[int row, int column]", 1, "column"),
        ("Map(x => x, |17)", 1, "void Calls.Map(System.Func<int, int> map, int e)", 1, "e"),
    ];
    for (caret, overloads, label, active, bold) in cases {
        let found = parameter_info(&host, doc, caret).await;
        assert_eq!(found, Some((overloads, label.to_owned(), active, bold.to_owned())), "{caret}");
    }
    // Closed after the `)` of the outermost call.
    assert_eq!(parameter_info(&host, doc, "Add(Add(1, total), 3);|").await, None);
    host.shutdown().await;
}
