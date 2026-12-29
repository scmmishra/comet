// Links Ghostty's terminal library (built by vt/build.sh), the shared shim in vt/comet-vt.c and the web view in webview/.
use std::path::PathBuf;
use std::process::Command;

fn main() {
    let zig_target = match std::env::var("TARGET").expect("cargo sets TARGET").as_str() {
        "aarch64-apple-darwin" => "aarch64-macos.13.0",
        "x86_64-apple-darwin" => "x86_64-macos.13.0",
        "aarch64-apple-ios" => "aarch64-ios",
        "aarch64-apple-ios-sim" => "aarch64-ios-simulator",
        other => panic!("Comet has no Ghostty build for {other}."),
    };
    let vt = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../vt");
    for file in ["ghostty.env", "build.sh", "comet-vt.c"] { println!("cargo:rerun-if-changed={}", vt.join(file).display()); }
    for var in ["ZIG", "COMET_VT_CACHE", "XDG_CACHE_HOME"] { println!("cargo:rerun-if-env-changed={var}"); }
    let built = Command::new(vt.join("build.sh")).arg(zig_target).output().expect("vt/build.sh runs");
    assert!(built.status.success(), "vt/build.sh {zig_target} failed:\n{}", String::from_utf8_lossy(&built.stderr));
    let dir = PathBuf::from(String::from_utf8(built.stdout).expect("a folder").trim());
    let pin = std::fs::read_to_string(vt.join("ghostty.env")).expect("vt/ghostty.env reads");
    let commit = pin.lines().find_map(|l| l.strip_prefix("GHOSTTY_COMMIT=")).expect("GHOSTTY_COMMIT");
    cc::Build::new().file(vt.join("comet-vt.c")).include(dir.join("include")).define("COMET_SNAPSHOT_FORMAT", format!("\"{}\"", &commit[..12]).as_str()).warnings(true).compile("comet-vt");
    // By path so macOS links the static archive rather than any sibling dylib.
    println!("cargo:rustc-link-arg={}", dir.join("lib/libghostty-vt.a").display());
    println!("cargo:rustc-link-lib=c++");
    for file in ["comet-webview.m", "comet-webview.h"] { println!("cargo:rerun-if-changed=webview/{file}"); }
    cc::Build::new().file("webview/comet-webview.m").flag("-fobjc-arc").warnings(true).compile("comet-webview");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=WebKit");
}
