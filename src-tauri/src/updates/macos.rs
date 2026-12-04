use rustix::fs::{flock, renameat_with, FlockOperation, RenameFlags, CWD};
use std::{fs, path::Path, process::Command};

fn run(command: &mut Command) -> Result<String, String> {
    let output = command.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "{} ({}) · {}",
            command.get_program().to_string_lossy(),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub(super) fn bundle_for(executable: &Path) -> Result<&Path, String> {
    executable
        .ancestors()
        .nth(3)
        .filter(|bundle| {
            bundle.extension().is_some_and(|ext| ext == "app")
                && executable.strip_prefix(bundle) == Ok(Path::new("Contents/MacOS/adbtool"))
        })
        .ok_or_else(|| "请从已安装的 ADB 工具集.app 中运行更新。".into())
}

fn bundle_metadata(bundle: &Path, key: &str) -> Result<String, String> {
    run(Command::new("/usr/bin/plutil")
        .args(["-extract", key, "raw", "-o", "-", "--"])
        .arg(bundle.join("Contents/Info.plist")))
}

fn check_bundle(bundle: &Path, version: &str) -> Result<(), String> {
    if bundle_metadata(bundle, "CFBundleIdentifier")? != "dev.adbtool.desktop"
        || bundle_metadata(bundle, "CFBundleShortVersionString")? != version
        || bundle_metadata(bundle, "CFBundleExecutable")? != "adbtool"
    {
        return Err(format!(
            "应用标识、可执行文件或版本与预期的 AdbTool {version} 不符。"
        ));
    }
    Ok(())
}

fn stage_image(image: &Path, staged: &Path) -> Result<(), String> {
    let mount = tempfile::tempdir().map_err(|e| e.to_string())?;
    run(Command::new("/usr/bin/hdiutil")
        .args([
            "attach",
            "-readonly",
            "-nobrowse",
            "-noautoopen",
            "-mountpoint",
        ])
        .arg(mount.path())
        .arg(image))?;
    let source = mount.path().join("ADB 工具集.app");
    let copy = if fs::symlink_metadata(&source).is_ok_and(|m| m.file_type().is_dir()) {
        run(Command::new("/usr/bin/ditto").arg(source).arg(staged))
    } else {
        Err("安装盘中缺少 ADB 工具集.app。".into())
    };
    let detach = run(Command::new("/usr/bin/hdiutil")
        .arg("detach")
        .arg(mount.path()))
    .or_else(|_| {
        run(Command::new("/usr/bin/hdiutil")
            .args(["detach", "-force"])
            .arg(mount.path()))
    });
    copy?;
    detach?;
    Ok(())
}

fn exchange(a: &Path, b: &Path) -> Result<(), String> {
    renameat_with(CWD, a, CWD, b, RenameFlags::EXCHANGE)
        .map_err(|e| format!("无法交换应用程序 · {e}"))
}

// Keep the original in the same filesystem until Launch Services accepts the new app.
pub(super) fn install(
    image: &Path,
    installed: &Path,
    current: &str,
    next: &str,
) -> Result<(), String> {
    if installed
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation")
    {
        return Err("当前应用在系统隔离位置运行。请先拖入「应用程序」，从那里打开后重试。".into());
    }
    let lock = fs::File::open(installed).map_err(|e| e.to_string())?;
    flock(&lock, FlockOperation::NonBlockingLockExclusive)
        .map_err(|e| format!("无法锁定正在更新的应用 · {e}"))?;
    check_bundle(installed, current)?;
    let parent = installed.parent().ok_or("无法定位应用安装目录")?;
    let stage = tempfile::Builder::new()
        .prefix(".adbtool-update-")
        .tempdir_in(parent)
        .map_err(|e| {
            format!("安装目录不可写。请从位于可写「应用程序」目录中的副本运行更新。{e}")
        })?;
    let staged = stage.path().join("ADB 工具集.app");
    stage_image(image, &staged)?;
    check_bundle(&staged, next)?;
    run(Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(&staged))?;
    exchange(&staged, installed)?;
    if let Err(error) = run(Command::new("/usr/bin/open").arg("-n").arg(installed)) {
        if let Err(rollback) = exchange(&staged, installed) {
            return Err(format!(
                "{error}；恢复失败 · {rollback}。原应用保存在 {}",
                stage.keep().display()
            ));
        }
        return Err(format!("新版启动失败，已恢复原应用 · {error}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn requires_a_real_application_layout() {
        let app = Path::new("/Applications/Renamed.app");
        assert_eq!(
            bundle_for(&app.join("Contents/MacOS/adbtool")).unwrap(),
            app
        );
        assert!(bundle_for(Path::new("/tmp/target/release/adbtool")).is_err());
        assert!(bundle_for(&app.join("Other/MacOS/adbtool")).is_err());
    }

    #[test]
    #[ignore = "requires a built macOS DMG and a previous app bundle; launches a temporary copy"]
    fn installs_dmg_and_relaunches_a_disposable_copy() {
        let base = std::path::PathBuf::from(std::env::var_os("ADBTOOL_TEST_BASE_APP").unwrap());
        let image = std::path::PathBuf::from(std::env::var_os("ADBTOOL_TEST_UPDATE_DMG").unwrap());
        let root = tempfile::tempdir().unwrap();
        let installed = root.path().canonicalize().unwrap().join("Update Test.app");
        run(Command::new("/usr/bin/ditto").arg(&base).arg(&installed)).unwrap();
        let old = bundle_metadata(&installed, "CFBundleShortVersionString").unwrap();
        let new = env!("CARGO_PKG_VERSION");
        assert_ne!(old, new);
        assert!(install(&image, &installed, &old, "0.0.0").is_err());
        check_bundle(&installed, &old).unwrap();
        install(&image, &installed, &old, new).unwrap();
        check_bundle(&installed, new).unwrap();
        let binary = installed.join("Contents/MacOS/adbtool");
        for _ in 0..40 {
            let processes =
                run(Command::new("/bin/ps").args(["-ax", "-o", "pid=,command="])).unwrap();
            for row in processes.lines() {
                if let Some((pid, cmd)) = row.trim().split_once(' ') {
                    if cmd.trim() == binary.to_str().unwrap() {
                        run(Command::new("/bin/kill").args(["-TERM", pid])).unwrap();
                        return;
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        panic!("updated application was not running at the disposable bundle path");
    }

    #[test]
    fn replacement_and_rollback_exchange_whole_bundles() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("Current.app");
        let b = root.path().join("New.app");
        for (bundle, version) in [(&a, "old"), (&b, "new")] {
            fs::create_dir(bundle).unwrap();
            fs::write(bundle.join("version"), version).unwrap();
        }
        exchange(&a, &b).unwrap();
        assert_eq!(fs::read(a.join("version")).unwrap(), b"new");
        exchange(&a, &b).unwrap();
        assert_eq!(fs::read(a.join("version")).unwrap(), b"old");
    }
}
