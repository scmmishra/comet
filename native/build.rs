// Links Ghostty's terminal library, which `vt/build.sh` builds for the target, and the shim in vt/comet-vt.c that the
// core runs too, so both set a terminal up and answer its program the same way.
use std::path::PathBuf;
use std::process::Command;

fn main() {
    let target = std::env::var("TARGET").expect("cargo sets TARGET");
    let zig_target = match target.as_str() {
        "aarch64-apple-darwin" => "aarch64-macos.13.0",
        "x86_64-apple-darwin" => "x86_64-macos.13.0",
        "aarch64-apple-ios" => "aarch64-ios",
        "aarch64-apple-ios-sim" => "aarch64-ios-simulator",
        other => panic!("Comet has no Ghostty build for {other}."),
    };
    let vt = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../vt");
    for file in ["ghostty.env", "build.sh", "comet-vt.c"] {
        println!("cargo:rerun-if-changed={}", vt.join(file).display());
    }
    for variable in ["ZIG", "COMET_VT_CACHE", "XDG_CACHE_HOME"] {
        println!("cargo:rerun-if-env-changed={variable}");
    }
    let built = Command::new(vt.join("build.sh")).arg(zig_target).output().expect("vt/build.sh runs");
    if !built.status.success() {
        panic!("vt/build.sh {zig_target} failed:\n{}", String::from_utf8_lossy(&built.stderr));
    }
    let dir = PathBuf::from(String::from_utf8(built.stdout).expect("a folder").trim());
    let pin = std::fs::read_to_string(vt.join("ghostty.env")).expect("vt/ghostty.env reads");
    let commit = pin.lines().find_map(|line| line.strip_prefix("GHOSTTY_COMMIT=")).expect("vt/ghostty.env names GHOSTTY_COMMIT");
    let format = format!("\"{}\"", &commit[..12]);
    cc::Build::new().file(vt.join("comet-vt.c")).include(dir.join("include")).define("COMET_SNAPSHOT_FORMAT", format.as_str()).warnings(true).compile("comet-vt");
    // By its path, since its folder holds the shared library too, and the macOS linker takes that for `-l`.
    println!("cargo:rustc-link-arg={}", dir.join("lib/libghostty-vt.a").display());
    // Ghostty's library carries C++ code, such as its SIMD paths.
    println!("cargo:rustc-link-lib=c++");
}
