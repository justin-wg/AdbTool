fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/bonjour.c");
        cc::Build::new().file("src/bonjour.c").compile("bonjour");
    } else if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=src/windows_mdns.c");
        cc::Build::new().file("src/windows_mdns.c").compile("windows_mdns");
        println!("cargo:rustc-link-lib=dnsapi");
        println!("cargo:rustc-link-lib=ws2_32");
    }
    tauri_build::build()
}
