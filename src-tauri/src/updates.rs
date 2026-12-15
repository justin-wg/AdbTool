use std::{cmp::Ordering, path::Path, sync::Mutex, time::Duration};

use reqwest::{redirect::Policy, Client};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::io::AsyncWriteExt;

#[cfg(target_os = "macos")]
mod macos;

const API: &str = "https://api.github.com/repos/justin-wg/AdbTool/releases/latest";
const REPO: &str = "https://github.com/justin-wg/AdbTool";
const RELEASE_PAGE: &str = "https://github.com/justin-wg/AdbTool/releases/latest";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Asset {
    name: String,
    size: u64,
    digest: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct Offer {
    tag: String,
    assets: Vec<Asset>,
}

#[derive(Default)]
pub struct Updates(Mutex<Option<Offer>>, tokio::sync::Mutex<()>);

fn select_release(
    release: Release,
    current: &Version,
    os: &str,
    arch: &str,
) -> Result<Option<Offer>, String> {
    let tag = &release.tag_name;
    let version = Version::parse(tag.strip_prefix('v').unwrap_or(tag))
        .map_err(|_| format!("GitHub 版本标签无法识别：{tag}"))?;
    if release.draft || release.prerelease || !version.pre.is_empty() {
        return Err("GitHub 未返回正式发布版本".into());
    }
    if version.cmp_precedence(current) != Ordering::Greater {
        return Ok(None);
    }
    let packages = match (os, arch) {
        ("macos", "aarch64") => vec![vec![format!("AdbTool-{version}-macos-arm64.dmg")]],
        ("macos", "x86_64") => vec![vec![format!("AdbTool-{version}-macos-x64.dmg")]],
        ("windows", arch @ ("x86" | "x86_64")) => {
            let suffix = if arch == "x86" { "x86" } else { "x64" };
            let base = format!("AdbTool-{version}-windows-{suffix}");
            vec![
                vec![format!("{base}-portable.exe"), format!("{base}.exe")],
                vec![format!("{base}-setup.exe")],
            ]
        }
        _ => Vec::new(),
    };
    let assets: Vec<_> = packages
        .iter()
        .filter_map(|names| {
            names
                .iter()
                .find_map(|name| {
                    release.assets.iter().find(|a| {
                        &a.name == name
                            && a.size > 0
                            && a.digest
                                .as_deref()
                                .and_then(|s| s.strip_prefix("sha256:"))
                                .is_some_and(|hex| {
                                    hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())
                                })
                    })
                })
                .cloned()
        })
        .collect();
    if assets.is_empty() {
        return Err(format!("{tag} 缺少适用于当前平台的下载包或 SHA-256 校验值"));
    }
    Ok(Some(Offer {
        tag: tag.clone(),
        assets,
    }))
}

fn github_client() -> Result<Client, String> {
    Client::builder()
        .user_agent(concat!("AdbTool/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(45))
        .redirect(Policy::custom(|attempt| {
            let url = attempt.url();
            let host = url.host_str().unwrap_or("");
            if attempt.previous().len() < 8
                && url.scheme() == "https"
                && (matches!(host, "github.com" | "api.github.com")
                    || host.ends_with(".githubusercontent.com"))
            {
                attempt.follow()
            } else {
                attempt.error("unexpected GitHub redirect")
            }
        }))
        .build()
        .map_err(|e| e.to_string())
}

async fn latest_release() -> Result<Release, String> {
    let mut response = github_client()?
        .get(API)
        .header("Accept", "application/vnd.github+json")
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("无法获取 GitHub Release：{e}"))?;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if data.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("GitHub 发布信息过大".into());
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|e| format!("发布信息无效：{e}"))
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    state: State<'_, Updates>,
) -> Result<Option<Offer>, String> {
    let release = latest_release().await?;
    let offer = select_release(
        release,
        &app.package_info().version,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )?;
    *state.0.lock().map_err(|e| e.to_string())? = offer.clone();
    Ok(offer)
}

fn verify(asset: &Asset, bytes: u64, hash: Sha256) -> Result<(), String> {
    let actual = format!("sha256:{:x}", hash.finalize());
    if bytes != asset.size
        || !asset
            .digest
            .as_deref()
            .is_some_and(|expected| actual.eq_ignore_ascii_case(expected))
    {
        return Err("下载文件的大小或 SHA-256 与 GitHub 发布记录不符".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, Updates>,
    tag: String,
    name: String,
    progress: Channel<u8>,
) -> Result<String, String> {
    let _update = state.1.try_lock().map_err(|_| "正在处理另一个更新")?;
    let asset = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .filter(|offer| offer.tag == tag)
        .and_then(|offer| offer.assets.iter().find(|asset| asset.name == name))
        .cloned()
        .ok_or("发布信息已变更，请重新检查更新")?;
    #[cfg(target_os = "macos")]
    {
        let binary = tauri::process::current_binary(&app.env()).map_err(|e| e.to_string())?;
        let bundle = macos::bundle_for(&binary)?.to_owned();
        let cache = tempfile::tempdir().map_err(|e| e.to_string())?;
        let image = save_asset(cache.path(), &tag, &asset, progress).await?;
        let next = tag.trim_start_matches('v').to_owned();
        let current = app.package_info().version.to_string();
        tauri::async_runtime::spawn_blocking(move || {
            macos::install(Path::new(&image), &bundle, &current, &next)
        })
        .await
        .map_err(|e| e.to_string())??;
        app.exit(0);
        Ok(String::new())
    }
    #[cfg(not(target_os = "macos"))]
    {
        #[cfg(windows)]
        if asset.name.ends_with("-setup.exe") {
            let cache = app
                .path()
                .app_cache_dir()
                .map_err(|e| e.to_string())?
                .join("updates");
            let setup = save_asset(&cache, &tag, &asset, progress).await?;
            std::process::Command::new(&setup)
                .args(["/P", "/UPDATE", "/R"])
                .current_dir(&cache)
                .spawn()
                .map_err(|e| format!("安装程序未能启动：{e}。已校验的安装包位于 {setup}"))?;
            app.exit(0);
            return Ok(String::new());
        }
        let dir = app.path().download_dir().map_err(|e| e.to_string())?;
        save_asset(&dir, &tag, &asset, progress).await
    }
}

async fn save_asset(
    dir: &Path,
    tag: &str,
    asset: &Asset,
    progress: Channel<u8>,
) -> Result<String, String> {
    let name = &asset.name;
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| e.to_string())?;
    let temp = tempfile::Builder::new()
        .prefix(".adbtool-update-")
        .tempfile_in(dir)
        .map_err(|e| e.to_string())?;
    let mut file = tokio::fs::File::from_std(temp.reopen().map_err(|e| e.to_string())?);
    let url = format!("{REPO}/releases/download/{tag}/{name}");
    let mut response = github_client()?
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("GitHub 下载失败：{}", e.without_url()))?;
    let mut hash = Sha256::new();
    let mut bytes = 0u64;
    let mut last_percent = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("下载中断：{}", e.without_url()))?
    {
        bytes += chunk.len() as u64;
        if bytes > asset.size {
            return Err("下载内容超过 GitHub 声明的大小".into());
        }
        hash.update(&chunk);
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        let percent = ((bytes as u128 * 100) / asset.size as u128) as u8;
        if percent != last_percent {
            let _ = progress.send(percent);
            last_percent = percent;
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    verify(asset, bytes, hash)?;
    let mut staged = temp;
    let path = Path::new(&name);
    for index in 0..1000 {
        let filename = if index == 0 {
            name.clone()
        } else {
            format!(
                "{} ({}).{}",
                path.file_stem().unwrap().to_string_lossy(),
                index,
                path.extension().unwrap().to_string_lossy()
            )
        };
        let target = dir.join(filename);
        match staged.persist_noclobber(&target) {
            Ok(_) => return Ok(target.to_string_lossy().into_owned()),
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => staged = e.file,
            Err(e) => return Err(e.error.to_string()),
        }
    }
    Err("下载目录中已有过多同名文件".into())
}

#[tauri::command]
pub fn open_project_page(page: &str) -> Result<(), String> {
    let url = match page {
        "developer" => "https://github.com/justin-wg",
        "repository" => REPO,
        _ => return Err("未知的项目链接".into()),
    };
    open::that_detached(url).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_release_page() -> Result<(), String> {
    open::that_detached(RELEASE_PAGE).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_downloads(app: AppHandle) -> Result<(), String> {
    open::that_detached(app.path().download_dir().map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn asset(name: &str) -> Asset {
        Asset {
            name: name.to_string(),
            size: 3,
            digest: Some(format!("sha256:{:x}", Sha256::digest(b"abc"))),
        }
    }
    fn release() -> Release {
        Release {
            tag_name: "v0.10.0".into(),
            draft: false,
            prerelease: false,
            assets: vec![
                asset("AdbTool-0.10.0-windows-x64-setup.exe"),
                asset("AdbTool-0.10.0-windows-x86.exe"),
                asset("AdbTool-0.10.0-windows-x64.exe"),
                asset("AdbTool-0.10.0-macos-arm64.dmg"),
            ],
        }
    }
    #[test]
    fn selects_only_newer_stable_assets_for_the_running_architecture() {
        let old = Version::new(0, 9, 10);
        for (os, arch, count) in [
            ("macos", "aarch64", 1),
            ("windows", "x86", 1),
            ("windows", "x86_64", 2),
        ] {
            assert_eq!(
                select_release(release(), &old, os, arch)
                    .unwrap()
                    .unwrap()
                    .assets
                    .len(),
                count
            );
        }
        assert!(select_release(release(), &old, "macos", "x86_64").is_err());
        for current in [Version::new(0, 10, 0), Version::new(1, 0, 0)] {
            assert!(select_release(release(), &current, "windows", "x86")
                .unwrap()
                .is_none());
        }
        let mut invalid = release();
        invalid.assets[1].digest = None;
        assert!(select_release(invalid, &old, "windows", "x86").is_err());
    }
    #[test]
    fn portable_download_prefers_the_new_name_and_shows_one_choice_per_format() {
        for (arch, suffix) in [("x86", "x86"), ("x86_64", "x64")] {
            let base = format!("AdbTool-0.10.0-windows-{suffix}");
            let portable = format!("{base}-portable.exe");
            let setup = format!("{base}-setup.exe");
            for include_legacy in [true, false] {
                let mut r = release();
                r.assets = vec![asset(&setup), asset(&portable)];
                if include_legacy {
                    r.assets.insert(0, asset(&format!("{base}.exe")));
                }
                let offer = select_release(r, &Version::new(0, 9, 0), "windows", arch)
                    .unwrap()
                    .unwrap();
                let names: Vec<_> = offer.assets.iter().map(|a| a.name.as_str()).collect();
                assert_eq!(names, [portable.as_str(), setup.as_str()]);
            }
        }
    }
    #[test]
    fn rejects_short_or_corrupt_downloads() {
        let a = asset("test.exe");
        for (bytes, size, ok) in [
            (b"abc".as_slice(), 3, true),
            (b"ab", 2, false),
            (b"bad", 3, false),
        ] {
            let mut h = Sha256::new();
            h.update(bytes);
            assert_eq!(verify(&a, size, h).is_ok(), ok);
        }
    }

    #[tokio::test]
    #[ignore = "downloads the current public GitHub release into a temporary directory"]
    async fn public_release_download() {
        let offer = select_release(
            latest_release().await.unwrap(),
            &Version::new(0, 0, 0),
            std::env::consts::OS,
            std::env::consts::ARCH,
        )
        .unwrap()
        .unwrap();
        let temp = tempfile::tempdir().unwrap();
        let asset = &offer.assets[0];
        std::fs::write(temp.path().join(&asset.name), b"existing file").unwrap();
        let path = save_asset(temp.path(), &offer.tag, asset, Channel::new(|_| Ok(())))
            .await
            .unwrap();
        assert_eq!(std::fs::metadata(path).unwrap().len(), asset.size);
        assert_eq!(
            std::fs::read(temp.path().join(&asset.name)).unwrap(),
            b"existing file"
        );
    }
}
