fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/bonjour.c");
        cc::Build::new().file("src/bonjour.c").compile("bonjour");
    }
    tauri_build::build()
}
