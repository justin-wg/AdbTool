use crate::adb::{self, Target};
use apk_info_axml::{ARSC, AXML};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::State;
use tempfile::TempDir;
use zip::{result::ZipError, ZipArchive};

const MANIFEST: &str = "AndroidManifest.xml";
const RESOURCES: &str = "resources.arsc";

#[derive(Serialize)]
pub struct ApkPreview {
    installed_version: Option<crate::apk_device::InstalledVersion>,
    file_name: String,
    size: u64,
    sha256: String,
    package: String,
    name: Option<String>,
    version_name: Option<String>,
    version_code: Option<String>,
    min_sdk: Option<String>,
    target_sdk: Option<String>,
    max_sdk: Option<String>,
    compile_sdk: Option<String>,
    launch_activity: Option<String>,
    abis: BTreeSet<String>,
    sections: Vec<ManifestSection>,
    manifest: String,
    notes: Vec<String>,
    install_block: Option<String>,
}

#[derive(Serialize)]
struct ManifestSection {
    title: &'static str,
    entries: Vec<ManifestEntry>,
}

#[derive(Serialize)]
struct ManifestEntry {
    tag: String,
    name: Option<String>,
    attributes: Vec<(String, String)>,
}

struct StagedApk {
    _directory: TempDir,
    path: PathBuf,
    target: Target,
    replace: bool,
    install_block: Option<String>,
}

struct DroppedApk {
    file: File,
    directory: TempDir,
    name: String,
    length: u64,
    written: u64,
}

struct Pending {
    drop_input: Option<DroppedApk>,
    token: String,
    staged: Option<StagedApk>,
}

#[derive(Default)]
pub struct ApkInstallState(Mutex<Option<Pending>>);

fn validate_token(token: &str) -> Result<(), String> {
    if token.is_empty()
        || token.len() > 64
        || !token.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
    {
        return Err("预览编号无效".into());
    }
    Ok(())
}

#[tauri::command]
pub fn begin_apk_drop(
    state: State<'_, ApkInstallState>,
    token: String,
    name: String,
    size: u64,
) -> Result<(), String> {
    validate_token(&token)?;
    if !name.to_ascii_lowercase().ends_with(".apk") || size == 0 {
        return Err("请选择一个有效的 APK 文件".into());
    }
    let directory = staging_directory()?;
    let file = File::create_new(directory.path().join("app.apk")).map_err(|e| e.to_string())?;
    let drop_input = Some(DroppedApk {
        directory,
        file,
        name,
        length: size,
        written: 0,
    });
    *state.0.lock().map_err(|e| e.to_string())? = Some(Pending {
        token,
        staged: None,
        drop_input,
    });
    Ok(())
}

#[tauri::command]
pub fn append_apk_drop(
    state: State<'_, ApkInstallState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let token = request
        .headers()
        .get("x-apk-token")
        .and_then(|s| s.to_str().ok());
    let offset = request
        .headers()
        .get("x-apk-offset")
        .and_then(|s| s.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("APK 数据块无效".into());
    };
    let mut state = state.0.lock().map_err(|e| e.to_string())?;
    let input = state
        .as_mut()
        .filter(|p| Some(p.token.as_str()) == token)
        .and_then(|p| p.drop_input.as_mut())
        .ok_or("APK 拖放已取消")?;
    if offset != Some(input.written) || bytes.len() as u64 > input.length - input.written {
        return Err("APK 数据块的位置或长度无效".into());
    }
    input.file.write_all(bytes).map_err(|e| e.to_string())?;
    input.written += bytes.len() as u64;
    Ok(())
}

#[tauri::command]
pub async fn inspect_apk(
    state: State<'_, ApkInstallState>,
    target: Target,
    path: Option<PathBuf>,
    token: String,
) -> Result<ApkPreview, String> {
    target.validate()?;
    validate_token(&token)?;
    let dropped = {
        let mut state = state.0.lock().map_err(|e| e.to_string())?;
        if path.is_some() {
            *state = Some(Pending {
                token: token.clone(),
                staged: None,
                drop_input: None,
            });
            None
        } else {
            Some(
                state
                    .as_mut()
                    .filter(|p| p.token == token)
                    .and_then(|p| p.drop_input.take())
                    .ok_or("APK 拖放已取消")?,
            )
        }
    };
    let result = async {
        let (mut preview, mut staged) =
            tauri::async_runtime::spawn_blocking(move || match (path, dropped) {
                (Some(path), _) => stage_apk(&path, target),
                (_, Some(input)) if input.length == input.written => {
                    drop(input.file);
                    inspect_staged(input.directory, input.name, input.length, target)
                }
                _ => Err("APK 文件未完整接收".into()),
            })
            .await
            .map_err(|e| format!("APK 读取任务未完成 · {e}"))??;
        preview.installed_version =
            crate::apk_device::installed_version(&staged.target, &preview.package)
                .await
                .map_err(|e| format!("无法确认设备上是否已有同包名应用 · {e}"))?;
        staged.replace = preview.installed_version.is_some();
        Ok((preview, staged))
    }
    .await;
    let mut pending = state.0.lock().map_err(|e| e.to_string())?;
    let current = pending
        .as_mut()
        .filter(|value| value.token == token)
        .ok_or("APK 预览已取消")?;
    match result {
        Ok((preview, staged)) => {
            current.staged = Some(staged);
            Ok(preview)
        }
        Err(error) => {
            *pending = None;
            Err(error)
        }
    }
}

#[tauri::command]
pub fn discard_apk(state: State<'_, ApkInstallState>, token: String) -> Result<(), String> {
    let mut pending = state.0.lock().map_err(|e| e.to_string())?;
    if pending.as_ref().is_some_and(|value| value.token == token) {
        *pending = None;
    }
    Ok(())
}

#[tauri::command]
pub async fn install_apk(
    state: State<'_, ApkInstallState>,
    token: String,
) -> Result<String, String> {
    let staged = {
        let mut pending = state.0.lock().map_err(|e| e.to_string())?;
        take_staged(&mut pending, &token)?
    };
    let result = adb::install_apk(staged.target.clone(), staged.path.clone(), staged.replace).await;
    let mut pending = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(current) = pending.as_mut().filter(|value| value.token == token) {
        if result.is_err() {
            current.staged = Some(staged);
        } else {
            *pending = None;
        }
    }
    result
}

fn take_staged(pending: &mut Option<Pending>, token: &str) -> Result<StagedApk, String> {
    let current = pending
        .as_mut()
        .filter(|value| value.token == token)
        .ok_or("APK 预览已失效，请重新选择文件")?;
    if let Some(reason) = current
        .staged
        .as_ref()
        .and_then(|staged| staged.install_block.as_ref())
    {
        return Err(reason.clone());
    }
    current
        .staged
        .take()
        .ok_or_else(|| "APK 未完成预览或正在安装".into())
}

fn stage_apk(path: &Path, target: Target) -> Result<(ApkPreview, StagedApk), String> {
    if !path.is_file()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("apk"))
    {
        return Err("请选择一个有效的 APK 文件".into());
    }
    let file_name = path
        .file_name()
        .ok_or("APK 文件名无效")?
        .to_string_lossy()
        .into_owned();
    let directory = staging_directory()?;
    let staged_path = directory.path().join("app.apk");
    let size = fs::copy(path, &staged_path).map_err(|e| format!("无法读取 APK · {e}"))?;
    inspect_staged(directory, file_name, size, target)
}

fn staging_directory() -> Result<TempDir, String> {
    let mut temp = tempfile::Builder::new();
    temp.prefix("adbtool-apk-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.permissions(fs::Permissions::from_mode(0o700));
    }
    temp.tempdir()
        .map_err(|e| format!("无法准备安装文件 · {e}"))
}

fn inspect_staged(
    directory: TempDir,
    file_name: String,
    size: u64,
    target: Target,
) -> Result<(ApkPreview, StagedApk), String> {
    let staged_path = directory.path().join("app.apk");
    let preview = read_apk(&staged_path, file_name, size)?;
    let install_block = preview.install_block.clone();
    Ok((
        preview,
        StagedApk {
            _directory: directory,
            path: staged_path,
            target,
            replace: false,
            install_block,
        },
    ))
}

fn read_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
    limit: u64,
) -> Result<Option<Vec<u8>>, String> {
    let file = match archive.by_name(name) {
        Ok(file) => file,
        Err(ZipError::FileNotFound) => return Ok(None),
        Err(error) => return Err(format!("无法读取 {name} · {error}")),
    };
    if file.size() > limit {
        return Err(format!("{name} 超出预览大小限制"));
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("无法解压 {name} · {e}"))?;
    if bytes.len() as u64 > limit {
        return Err(format!("{name} 超出预览大小限制"));
    }
    Ok(Some(bytes))
}

fn validate_manifest(bytes: &[u8]) -> Result<(), String> {
    let invalid = || "AndroidManifest.xml 的二进制结构无效".to_owned();
    if bytes.len() < 8
        || bytes[..4] != [3, 0, 8, 0]
        || u32::from_le_bytes(bytes[4..8].try_into().map_err(|_| invalid())?) as usize
            != bytes.len()
    {
        return Err(invalid());
    }
    let mut chunks = &bytes[8..];
    let mut depth = 0_u32;
    while !chunks.is_empty() {
        let header = chunks.get(..8).ok_or_else(invalid)?;
        let size = u32::from_le_bytes(header[4..8].try_into().map_err(|_| invalid())?) as usize;
        if size < 8 || size > chunks.len() {
            return Err(invalid());
        }
        match u16::from_le_bytes([header[0], header[1]]) {
            0x0102 => {
                depth += 1;
                if depth > 64 {
                    return Err("AndroidManifest.xml 的嵌套层数超出预览限制".into());
                }
            }
            0x0103 => depth = depth.checked_sub(1).ok_or_else(invalid)?,
            _ => {}
        }
        chunks = &chunks[size..];
    }
    (depth == 0).then_some(()).ok_or_else(invalid)
}

fn read_apk(path: &Path, file_name: String, size: u64) -> Result<ApkPreview, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut zip = ZipArchive::new(file).map_err(|e| format!("文件不是可读取的 APK · {e}"))?;
    let manifest_bytes = read_entry(&mut zip, MANIFEST, 4 * 1024 * 1024)?
        .ok_or("APK 中缺少 AndroidManifest.xml，请选择单个 APK")?;
    validate_manifest(&manifest_bytes)?;
    let mut notes = Vec::new();
    let resources = match read_entry(&mut zip, RESOURCES, 64 * 1024 * 1024) {
        Ok(Some(bytes)) => match ARSC::new(&mut bytes.as_slice()) {
            Ok(resources) => Some(resources),
            Err(error) => {
                notes.push(format!("部分资源名称无法解析 · {error}"));
                None
            }
        },
        Ok(None) => None,
        Err(error) => {
            notes.push(error);
            None
        }
    };
    let manifest = AXML::new(&mut manifest_bytes.as_slice(), resources.as_ref())
        .map_err(|e| format!("无法读取 AndroidManifest.xml · {e}"))?;
    let root = &manifest.root;
    if root.name() != "manifest" {
        return Err("AndroidManifest.xml 缺少 manifest 元素".into());
    }
    let package = root
        .attr("package")
        .filter(|package| !package.is_empty())
        .ok_or("Manifest 未声明应用包名")?
        .to_owned();
    if package != "android" && adb::validate_package(&package).is_err() {
        return Err("Manifest 声明的应用包名无效".into());
    }

    let app = root.childrens().find(|item| item.name() == "application");
    let resolved =
        |tag: &str, key: &str| manifest.get_attribute_value(tag, key, resources.as_ref());
    let launch_activity = app
        .into_iter()
        .flat_map(|item| item.childrens())
        .filter(|item| matches!(item.name(), "activity" | "activity-alias"))
        .find(|item| {
            item.childrens()
                .filter(|filter| filter.name() == "intent-filter")
                .any(|filter| {
                    let has = |tag, name| {
                        filter
                            .childrens()
                            .any(|child| child.name() == tag && child.attr("name") == Some(name))
                    };
                    has("action", "android.intent.action.MAIN")
                        && (has("category", "android.intent.category.LAUNCHER")
                            || has("category", "android.intent.category.LEANBACK_LAUNCHER"))
                })
        })
        .and_then(|item| item.attr("name"))
        .map(str::to_owned);
    let number = |text: &str| {
        if let Some(hex) = text.strip_prefix("0x") {
            u32::from_str_radix(hex, 16).ok()
        } else {
            text.parse::<u32>().ok()
        }
    };
    let version_code = root.attr("versionCode").map(|low| match number(low) {
        Some(low) => {
            let high = root.attr("versionCodeMajor").and_then(number).unwrap_or(0);
            ((u64::from(high) << 32) | u64::from(low)).to_string()
        }
        None => low.to_owned(),
    });
    let install_block = if root.attr("split").is_some_and(|split| !split.is_empty())
        || app.and_then(|item| item.attr("isSplitRequired")) == Some("true")
        || root
            .attr("requiredSplitTypes")
            .is_some_and(|types| !types.is_empty())
    {
        Some("这个 APK 依赖拆分包，请选择可单独安装的完整 APK。".to_owned())
    } else {
        None
    };

    let groups = [
        (
            "请求权限",
            vec![
                "uses-permission",
                "uses-permission-sdk-23",
                "uses-permission-sdk-m",
            ],
        ),
        (
            "声明权限",
            vec!["permission", "permission-group", "permission-tree"],
        ),
        (
            "设备要求与依赖",
            vec![
                "uses-feature",
                "uses-configuration",
                "supports-screens",
                "compatible-screens",
                "uses-library",
                "uses-native-library",
                "uses-split",
            ],
        ),
        (
            "应用与组件",
            vec![
                "application",
                "activity",
                "activity-alias",
                "service",
                "receiver",
                "provider",
                "instrumentation",
            ],
        ),
        (
            "Manifest 其他声明",
            vec!["queries", "meta-data", "property"],
        ),
    ];
    let sections = groups
        .into_iter()
        .map(|(title, tags)| ManifestSection {
            title,
            entries: root
                .descendants()
                .filter(|item| tags.contains(&item.name()))
                .map(|item| ManifestEntry {
                    tag: item.name().to_owned(),
                    name: item.attr("name").map(str::to_owned),
                    attributes: item
                        .attributes()
                        .filter(|attr| attr.name() != "name")
                        .map(|attr| (attr.name().to_owned(), attr.value().to_owned()))
                        .collect(),
                })
                .collect(),
        })
        .filter(|section| !section.entries.is_empty())
        .collect();
    let abis = zip
        .file_names()
        .filter_map(|name| {
            let (abi, file) = name.strip_prefix("lib/")?.split_once('/')?;
            (!abi.is_empty() && file.ends_with(".so")).then(|| abi.to_owned())
        })
        .collect();
    let mut checksum = Sha256::new();
    std::io::copy(
        &mut File::open(path).map_err(|e| e.to_string())?,
        &mut checksum,
    )
    .map_err(|e| format!("无法计算 APK 摘要 · {e}"))?;

    Ok(ApkPreview {
        installed_version: None,
        file_name,
        size,
        sha256: format!("{:x}", checksum.finalize()),
        package,
        name: resolved("application", "label")
            .filter(|label| !label.is_empty() && !label.starts_with('@')),
        version_name: resolved("manifest", "versionName"),
        version_code,
        min_sdk: resolved("uses-sdk", "minSdkVersion"),
        target_sdk: resolved("uses-sdk", "targetSdkVersion"),
        max_sdk: resolved("uses-sdk", "maxSdkVersion"),
        compile_sdk: resolved("manifest", "compileSdkVersion")
            .or_else(|| resolved("manifest", "platformBuildVersionCode")),
        launch_activity,
        abis,
        sections,
        manifest: manifest.get_xml_string(),
        notes,
        install_block,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Target {
        Target {
            serial: "fixture".into(),
            transport_id: Some(7),
            server_port: 5037,
        }
    }

    #[test]
    fn confirmation_only_takes_the_matching_preview_once() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("app.apk");
        fs::write(&path, b"fixture").unwrap();
        let staged = StagedApk {
            _directory: directory,
            path: path.clone(),
            target: target(),
            replace: false,
            install_block: None,
        };
        let mut pending = Some(Pending {
            drop_input: None,
            token: "abc".into(),
            staged: Some(staged),
        });
        assert!(take_staged(&mut pending, "different").is_err());
        let staged = take_staged(&mut pending, "abc").unwrap();
        assert_eq!(staged.target.transport_id, Some(7));
        assert!(take_staged(&mut pending, "abc").is_err());
        assert!(path.is_file());
        drop(staged);
        assert!(!path.exists());
    }

    #[test]
    fn rejects_truncated_or_non_binary_manifest() {
        assert!(validate_manifest(b"<manifest/>").is_err());
        assert!(validate_manifest(&[3, 0, 8, 0, 16, 0, 0, 0]).is_err());
        let expected = [3, 0, 8, 0, 16, 0, 0, 0, 2, 1, 8, 0, 8, 0, 0, 0];
        assert!(validate_manifest(&expected).is_err());
    }

    #[test]
    #[ignore = "requires the sample APK generated with Android build tools"]
    fn inspects_aapt_fixture_and_preserves_the_reviewed_file() {
        let original = PathBuf::from(std::env::var_os("ADBTOOL_APK_FIXTURE").unwrap());
        let workspace = tempfile::tempdir().unwrap();
        let source = workspace.path().join("示例 应用.apk");
        fs::copy(original, &source).unwrap();
        let (preview, staged) = stage_apk(&source, target()).unwrap();
        assert_eq!(preview.package, "dev.adbtool.previewfixture");
        assert_eq!(preview.name.as_deref(), Some("预览示例"));
        assert_eq!(preview.version_name.as_deref(), Some("2.4.0"));
        assert_eq!(preview.version_code.as_deref(), Some("4294967338"));
        assert_eq!(preview.min_sdk.as_deref(), Some("23"));
        assert_eq!(preview.target_sdk.as_deref(), Some("30"));
        assert_eq!(preview.launch_activity.as_deref(), Some(".MainActivity"));
        assert!(preview.sections.iter().any(|section| section
            .entries
            .iter()
            .any(|entry| entry.name.as_deref() == Some("android.permission.INTERNET"))));
        assert!(
            preview.manifest.contains("intent-filter") && preview.manifest.contains("uses-feature")
        );
        assert!(preview.install_block.is_none());
        let prior = fs::read(&source).unwrap();
        assert_eq!(preview.sha256, format!("{:x}", Sha256::digest(&prior)));
        fs::write(&source, b"replaced").unwrap();
        assert_eq!(fs::read(staged.path).unwrap(), prior);
        assert!(stage_apk(&source, target()).is_err());
    }
}
