use crate::adb::{self, shell_quote, Target};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    Emitter, Manager, Resource, WebviewWindow,
};
use tempfile::NamedTempFile;
use tokio::{
    fs::File,
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
};

#[derive(Debug, Serialize)]
pub struct Entry {
    name: String,
    kind: String,
    size: Option<u64>,
    modified: Option<i64>,
}

fn device_path(path: &str) -> Result<&str, String> {
    if path.starts_with('/')
        && path.len() <= 4096
        && !path.contains('\0')
        && !path.split('/').any(|part| part == ".." || part == ".")
    {
        Ok(if path.trim_end_matches('/').is_empty() {
            "/"
        } else {
            path.trim_end_matches('/')
        })
    } else {
        Err("请输入有效的设备绝对路径".into())
    }
}

fn file_path(path: &str) -> Result<&str, String> {
    let path = device_path(path)?;
    if path == "/" || path.is_empty() {
        return Err("请选择一个具体的文件或文件夹".into());
    }
    Ok(path)
}

fn parse_entries(result: &str, batched: bool) -> Result<Vec<Entry>, String> {
    const INVALID: &str = "设备文件列表格式异常";
    if !result.is_empty() && !result.ends_with('\0') {
        return Err(INVALID.into());
    }
    let mut fields = result.split_terminator('\0');
    let mut entries = Vec::new();
    let mut add = |kind: &str, props: &str, name: &str| -> Result<(), String> {
        if name.is_empty() || name.contains('/') || matches!(name, "." | "..") {
            return Err(INVALID.into());
        }
        let (size, modified) = props.split_once(':').ok_or(INVALID)?;
        let size = size.parse().ok();
        let modified = modified.parse().ok();
        if batched && (size.is_none() || modified.is_none()) {
            return Err(INVALID.into());
        }
        entries.push(Entry {
            name: name.into(),
            kind: kind.into(),
            size,
            modified,
        });
        Ok(())
    };
    while let Some(kinds) = fields.next() {
        let properties = fields.next().ok_or(INVALID)?;
        if !batched {
            if !matches!(kinds, "file" | "dir" | "link") {
                return Err(INVALID.into());
            }
            add(kinds, properties, fields.next().ok_or(INVALID)?)?;
            continue;
        }
        if kinds.is_empty() || kinds.len() > 128 {
            return Err(INVALID.into());
        }
        let mut props = properties.lines();
        for kind in kinds.bytes() {
            let kind = match kind {
                b'd' => "dir",
                b'l' => "link",
                b'f' => "file",
                _ => return Err(INVALID.into()),
            };
            let name = fields.next().and_then(|s| s.strip_prefix("./")).ok_or(INVALID)?;
            add(kind, props.next().ok_or(INVALID)?, name)?;
        }
        if props.next().is_some() {
            return Err(INVALID.into());
        }
    }
    entries.sort_by_cached_key(|entry| (entry.kind != "dir", entry.name.to_lowercase()));
    Ok(entries)
}

#[tauri::command]
pub async fn list_files(target: Target, root: bool, path: String) -> Result<Vec<Entry>, String> {
    let path = shell_quote(device_path(&path)?);
    // One stat and one NUL-delimited printf per batch. Android may launch an
    // external process even for printf. Keep shell arguments below ARG_MAX.
    const BATCH: &str = r##"batch() {
  [ "$#" = 0 ] && return 0
  props=$(stat -c "%s:%Y" "$@") || return 1
  printf "%s\0" "$kinds" "$props" "$@"
}
set --
kinds=
for f in ./* ./.[!.]* ./..?*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  if [ -d "$f" ]; then kinds=${kinds}d
  elif [ -L "$f" ]; then kinds=${kinds}l
  else kinds=${kinds}f; fi
  set -- "$@" "$f"
  if [ "$#" -ge 128 ]; then
    batch "$@" || exit 1
    set --
    kinds=
  fi
done
batch "$@""##;
    let fast = format!("cd {path} || exit 1; {BATCH}");
    let result = adb::output(
        adb::shell_command(&target, root, &fast)?,
        Duration::from_secs(60),
    )
    .await?;
    if result.ok && result.error.is_empty() {
        if let Ok(entries) = parse_entries(&result.text, true) {
            return Ok(entries);
        }
    }
    // Older Android shells and restricted directories may not support batched stat.
    let script = format!(
        "cd {path} || exit 1; for f in ./* ./.[!.]* ./..?*; do
      [ -e \"$f\" ] || [ -L \"$f\" ] || continue
      if [ -L \"$f\" ] && [ ! -d \"$f\" ]; then kind=link;
      elif [ -d \"$f\" ]; then kind=dir; else kind=file; fi
      props=$(stat -c '%s:%Y' \"$f\" 2>/dev/null) || props=:
      printf '%s\\0%s\\0%s\\0' \"$kind\" \"$props\" \"${{f#./}}\"
    done"
    );
    let result = adb::output(
        adb::shell_command(&target, root, &script)?,
        Duration::from_secs(120),
    )
    .await?
    .checked()?;
    parse_entries(&result, false)
}

#[derive(Debug, Serialize)]
pub struct StorageEntry {
    name: String,
    kind: String,
    bytes: Option<u64>,
    partial: bool,
}

fn parse_storage_entries(output: &str) -> Result<Vec<StorageEntry>, String> {
    let fields: Vec<_> = output.split_terminator('\0').collect();
    if fields.len() % 4 != 0 || (!output.is_empty() && !output.ends_with('\0')) {
        return Err("设备返回的目录统计格式异常".into());
    }
    let mut items: Vec<_> = fields
        .chunks_exact(4)
        .map(|field| StorageEntry {
            name: field[3].into(),
            kind: field[0].into(),
            bytes: field[1]
                .parse::<u64>()
                .ok()
                .and_then(|value| value.checked_mul(1024)),
            partial: field[2] != "0",
        })
        .collect();
    items.sort_by(|a, b| b.bytes.cmp(&a.bytes).then(a.name.cmp(&b.name)));
    Ok(items)
}

#[tauri::command]
pub async fn scan_directory_storage(
    target: Target,
    root: bool,
    path: String,
) -> Result<Vec<StorageEntry>, String> {
    let folder = shell_quote(device_path(&path)?);
    let script = format!(
        r#"cd {folder} || exit 1
[ -r . ] && [ -x . ] || {{ echo '目录不可读取' >&2; exit 1; }}
command -v du >/dev/null 2>&1 || {{ echo '设备未提供 du 工具' >&2; exit 1; }}
physical=$(pwd -P)
for f in ./* ./.[!.]* ./..?*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    if [ -L "$f" ]; then kind=link; elif [ -d "$f" ]; then kind=dir; else kind=file; fi
    if [ "$physical" = / ] && {{ [ "$f" = ./proc ] || [ "$f" = ./sys ] || [ "$f" = ./dev ]; }}; then
        kb=; status=1
    else
        size=$(du -skx "$f" 2>/dev/null); status=$?
        kb=${{size%%[[:space:]]*}}
        if [ "$status" != 0 ] && [ "$kb" = 0 ]; then kb=; fi
    fi
    printf '%s\0%s\0%s\0%s\0' "$kind" "$kb" "$status" "${{f#./}}"
done"#
    );
    let response = adb::output(
        adb::shell_command(&target, root, &script)?,
        Duration::from_secs(120),
    )
    .await?
    .checked()?;
    parse_storage_entries(&response)
}

fn rename_script(from: &str, to: &str) -> String {
    format!(
        "if [ -e {to} ] || [ -L {to} ]; then echo '目标已存在' >&2; exit 17; fi; \
             mv -n -- {from} {to} && [ ! -e {from} ] && [ ! -L {from} ]"
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileAction {
    NewFolder,
    Rename,
    Remove,
}

#[tauri::command]
pub async fn file_action(
    mut target: Target,
    root: bool,
    action: FileAction,
    path: String,
    to: Option<String>,
) -> Result<(), String> {
    target.transport_id = None;
    let path = shell_quote(file_path(&path)?);
    let script = match action {
        FileAction::NewFolder => format!("mkdir -- {path}"),
        FileAction::Rename => rename_script(
            &path,
            &shell_quote(file_path(to.as_deref().ok_or("需要目标路径")?)?),
        ),
        FileAction::Remove => format!("rm -r -- {path}"),
    };
    adb::shell(&target, root, &script).await?.checked()?;
    Ok(())
}

fn destination_parent(path: &Path) -> Result<&Path, String> {
    if path.exists() {
        return Err("本机目标已存在，请使用不同的文件名".into());
    }
    path.parent()
        .filter(|parent| parent.is_dir())
        .ok_or_else(|| "本机目标目录不存在".into())
}

fn temporary_neighbor(path: &Path) -> Result<NamedTempFile, String> {
    NamedTempFile::new_in(destination_parent(path)?).map_err(|error| error.to_string())
}

pub fn save_local(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = temporary_neighbor(path)?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    file.persist_noclobber(path)
        .map_err(|error| error.error.to_string())?;
    Ok(())
}

#[derive(Clone, Serialize)]
struct Progress<'a> {
    id: &'a str,
    bytes: u64,
    total: u64,
}

#[derive(Clone, Copy)]
struct TransferProgress<'a> {
    window: Option<&'a WebviewWindow>,
    id: &'a str,
    total: u64,
}

impl TransferProgress<'_> {
    fn emit(&self, bytes: u64) {
        if let Some(window) = self.window {
            let _ = window.emit(
                "transfer-progress",
                Progress {
                    id: self.id,
                    bytes,
                    total: self.total,
                },
            );
        }
    }
}

async fn copy(
    mut from: impl AsyncRead + Unpin,
    mut to: impl AsyncWrite + Unpin,
    progress: TransferProgress<'_>,
) -> Result<u64, String> {
    let mut buffer = vec![0; 128 * 1024];
    let mut transferred = 0;
    let mut last = Instant::now();
    loop {
        let count = from
            .read(&mut buffer)
            .await
            .map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        to.write_all(&buffer[..count])
            .await
            .map_err(|error| error.to_string())?;
        transferred += count as u64;
        if last.elapsed() >= Duration::from_millis(125) {
            progress.emit(transferred);
            last = Instant::now();
        }
    }
    to.flush().await.map_err(|error| error.to_string())?;
    progress.emit(transferred);
    Ok(transferred)
}

async fn download(
    window: Option<&WebviewWindow>,
    id: &str,
    target: &Target,
    root: bool,
    remote: &str,
    local: &Path,
    folder: bool,
) -> Result<(), String> {
    let quoted = shell_quote(remote);
    let mut progress = TransferProgress {
        window,
        id,
        total: 0,
    };
    if folder {
        let script = format!("cd -P {quoted} && tar -cf - .");
        return download_archive(target, root, &script, local, progress).await;
    }

    let mut staging = tempfile::Builder::new();
    staging.prefix(".adbtool-download-");
    #[cfg(unix)]
    staging.permissions(std::fs::Permissions::from_mode(0o700));
    let staging = staging
        .tempdir_in(destination_parent(local)?)
        .map_err(|error| error.to_string())?;
    let payload = staging.path().join("download");
    let mut before = remote_file_stamp(target, root, &quoted).await?;
    let mut retried = false;
    let received = loop {
        progress.total = if before.generated { 0 } else { before.size };
        progress.emit(0);
        let bytes = if root || before.generated {
            read_file_stream(target, root, &quoted, &payload, progress, before.generated).await?
        } else {
            match pull_file(target, remote, &payload, progress).await {
                Ok(size) => size,
                // A device can grant shell access to a path that file sync cannot open.
                Err(error) if error.contains("Permission denied") => {
                    read_file_stream(target, false, &quoted, &payload, progress, false).await?
                }
                Err(error) => return Err(error),
            }
        };
        if before.generated {
            break bytes;
        }
        let after = remote_file_stamp(target, root, &quoted).await?;
        match verify_download(&before, &after, bytes) {
            Ok(()) => break bytes,
            Err(error) if retried => return Err(error),
            Err(_) => {
                retried = true;
                before = after;
            }
        }
    };
    #[cfg(unix)]
    {
        tokio::fs::set_permissions(&payload, std::fs::Permissions::from_mode(0o600))
            .await
            .map_err(|error| error.to_string())?;
    }
    tempfile::TempPath::try_from_path(payload)
        .map_err(|error| error.to_string())?
        .persist_noclobber(local)
        .map_err(|error| error.error.to_string())?;
    progress.emit(received);
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct RemoteFileStamp {
    size: u64,
    attributes: String,
    generated: bool,
}

impl RemoteFileStamp {
    fn parse(output: &str) -> Result<Self, String> {
        let mut lines = output.lines();
        let attributes = lines.next().unwrap_or_default().trim();
        let size = attributes
            .split_whitespace()
            .next()
            .and_then(|size| size.parse().ok())
            .ok_or("无法获取设备文件大小")?;
        // procfs and sysfs report placeholder sizes for dynamically generated files.
        let generated = matches!(lines.next().map(str::trim), Some("9fa0" | "62656572"));
        Ok(Self {
            size,
            attributes: attributes.to_owned(),
            generated,
        })
    }
}

async fn remote_file_stamp(
    target: &Target,
    root: bool,
    path: &str,
) -> Result<RemoteFileStamp, String> {
    let script = format!("test -f {path} && stat -L -c '%s %y %i %d' {path} && (stat -f -c %t {path} 2>/dev/null || true)");
    RemoteFileStamp::parse(&adb::shell(target, root, &script).await?.checked()?)
}

fn verify_download(
    before: &RemoteFileStamp,
    after: &RemoteFileStamp,
    received: u64,
) -> Result<(), String> {
    if before != after {
        return Err("设备文件在下载期间发生变化，请等文件写入完成后再试".into());
    }
    if received != before.size {
        return Err(format!(
            "下载数据不完整（应收 {} 字节，实收 {received} 字节）",
            before.size
        ));
    }
    Ok(())
}

async fn pull_file(
    target: &Target,
    remote: &str,
    local: &Path,
    progress: TransferProgress<'_>,
) -> Result<u64, String> {
    let mut command = adb::command(Some(target))?;
    command.arg("pull").arg(remote).arg(local);
    let mut monitor = tokio::time::interval(Duration::from_millis(125));
    let transfer = command.output();
    tokio::pin!(transfer);
    let status = loop {
        tokio::select! {
            result = &mut transfer => break result.map_err(adb::process_error)?,
            _ = monitor.tick(), if progress.window.is_some() => {
                if let Ok(metadata) = tokio::fs::metadata(local).await {
                    progress.emit(metadata.len());
                }
            }
        }
    };
    adb::Output::from_process(status)
        .checked()
        .map_err(|error| format!("ADB 下载失败 · {error}"))?;
    let metadata = tokio::fs::metadata(local)
        .await
        .map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("设备没有返回普通文件".into());
    }
    Ok(metadata.len())
}

const STREAM_COMPLETE: &str = "ADBTOOL_DOWNLOAD_COMPLETE";

async fn read_file_stream(
    target: &Target,
    root: bool,
    quoted: &str,
    local: &Path,
    progress: TransferProgress<'_>,
    generated: bool,
) -> Result<u64, String> {
    let script = if generated {
        format!("cat -- {quoted} && printf '%s\\n' {STREAM_COMPLETE} >&2")
    } else {
        format!("cat -- {quoted}")
    };
    let file = File::create(local)
        .await
        .map_err(|error| error.to_string())?;
    stream_download(target, root, &script, file, progress, generated).await
}

async fn download_archive(
    target: &Target,
    root: bool,
    script: &str,
    local: &Path,
    progress: TransferProgress<'_>,
) -> Result<(), String> {
    let temp = temporary_neighbor(local)?;
    let file = File::from_std(temp.reopen().map_err(|error| error.to_string())?);
    stream_download(target, root, script, file, progress, false).await?;
    temp.persist_noclobber(local)
        .map_err(|error| error.error.to_string())?;
    Ok(())
}

async fn stream_download(
    target: &Target,
    root: bool,
    script: &str,
    file: File,
    progress: TransferProgress<'_>,
    verify_completion: bool,
) -> Result<u64, String> {
    let mut child = adb::shell_command(target, root, script)?
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(adb::process_error)?;
    let stdout = child.stdout.take().ok_or("无法读取 ADB 输出")?;
    let (bytes, status) = tokio::join!(copy(stdout, file, progress), child.wait_with_output());
    let status = adb::Output::from_process(status.map_err(adb::process_error)?);
    let completed = status.error.lines().any(|line| line == STREAM_COMPLETE);
    status.checked()?;
    if verify_completion && !completed {
        return Err("设备未确认文件读取完成，请检查连接后重试".into());
    }
    bytes
}

fn split_apk_script(paths: &[String]) -> Result<String, String> {
    let (directory, _) = paths
        .first()
        .and_then(|path| path.rsplit_once('/'))
        .ok_or("APK 路径无效")?;
    let mut names = Vec::with_capacity(paths.len());
    for path in paths {
        let (parent, name) = file_path(path)?.rsplit_once('/').ok_or("APK 路径无效")?;
        if parent != directory || names.contains(&name) {
            return Err("设备返回的分包路径无法打包".into());
        }
        names.push(name);
    }
    let files = names
        .iter()
        .map(|name| shell_quote(&format!("./{name}")))
        .collect::<Vec<_>>()
        .join(" ");
    let directory = shell_quote(if directory.is_empty() { "/" } else { directory });
    Ok(format!("cd -P {directory} && tar -cf - {files}"))
}

#[tauri::command]
pub async fn export_apk(
    mut target: Target,
    package: String,
    user_id: u32,
    use_su: bool,
    split: bool,
    local: PathBuf,
) -> Result<(), String> {
    target.transport_id = None;
    let paths = adb::apk_paths(&target, &package, user_id).await?;
    if split != (paths.len() > 1) {
        return Err("应用 APK 在导出前发生变化，请重试".into());
    }
    if split {
        let script = split_apk_script(&paths)?;
        download_archive(
            &target,
            use_su,
            &script,
            &local,
            TransferProgress {
                window: None,
                id: "",
                total: 0,
            },
        )
        .await
    } else {
        let apk = file_path(&paths[0])?;
        download(None, "", &target, use_su, apk, &local, false).await
    }
}

struct EditCheck {
    original: String,
    replacement: String,
}

fn replace_script(temp: &str, dest: &str, check: &EditCheck) -> String {
    // Both names are shell-quoted, with the temporary file on the same filesystem.
    format!(
        r#"set -e
[ -f {dest} ] && [ ! -L {dest} ] && [ -w {dest} ] || {{ echo '原文件已移动、为符号链接或不可写' >&2; exit 1; }}
sum=$(sha256sum < {temp})
[ "${{sum%% *}}" = '{new_hash}' ] || {{ echo '写入内容校验失败' >&2; exit 1; }}
owner=$(stat -c '%u:%g' {dest})
mode=$(stat -c '%a' {dest})
if [ "$(stat -c '%u:%g' {temp})" != "$owner" ]; then chown "$owner" {temp}; fi
if [ "$(stat -c '%a' {temp})" != "$mode" ]; then chmod "$mode" {temp}; fi
sum=$(sha256sum < {dest})
[ "${{sum%% *}}" = '{old_hash}' ] || {{ echo '设备上的文件已被修改，未覆盖。请保留编辑内容后重新打开文件。' >&2; exit 1; }}
mv -f -- {temp} {dest}"#,
        new_hash = check.replacement,
        old_hash = check.original
    )
}

fn encode_text(text: &str, encoding: &str, bom: bool) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    match encoding {
        "UTF-8" => {
            if bom {
                bytes.extend_from_slice(b"\xEF\xBB\xBF");
            }
            bytes.extend_from_slice(text.as_bytes());
        }
        "UTF-16LE" | "UTF-16BE" => {
            for unit in std::iter::once(0xfeff).chain(text.encode_utf16()) {
                let pair = if encoding == "UTF-16LE" {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                };
                bytes.extend_from_slice(&pair);
            }
        }
        "GB18030" => {
            let (encoded, _, errors) = encoding_rs::GB18030.encode(text);
            if errors {
                return Err("有字符无法按 GB18030 编码保存".into());
            }
            bytes = encoded.into_owned();
        }
        _ => return Err("不支持的文本编码".into()),
    }
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("编辑后的文本超过 2 MiB，请下载后在电脑上编辑".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn save_device_text(
    target: Target,
    root: bool,
    path: String,
    original: String,
    text: String,
    encoding: String,
    bom: bool,
) -> Result<String, String> {
    static SAVING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let path = file_path(&path)?;
    if original.len() != 64 || !original.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("无效的原文件校验值".into());
    }
    let bytes = encode_text(&text, &encoding, bom)?;
    let replacement = format!("{:x}", Sha256::digest(&bytes));
    let check = EditCheck {
        original,
        replacement,
    };
    let mut local = NamedTempFile::new().map_err(|e| e.to_string())?;
    local.write_all(&bytes).map_err(|e| e.to_string())?;
    let _guard = SAVING.lock().await;
    upload(
        None,
        "edit",
        &target,
        root,
        path,
        local.path(),
        Some(&check),
    )
    .await?;
    Ok(check.replacement)
}

async fn upload(
    window: Option<&WebviewWindow>,
    id: &str,
    target: &Target,
    root: bool,
    path: &str,
    local: &Path,
    edit: Option<&EditCheck>,
) -> Result<(), String> {
    let metadata = tokio::fs::metadata(local)
        .await
        .map_err(|error| error.to_string())?;
    if !local.is_absolute() || !metadata.is_file() {
        return Err("请选择本机普通文件".into());
    }
    let total = metadata.len();
    let parent = path
        .rsplit_once('/')
        .map(|(parent, _)| if parent.is_empty() { "/" } else { parent })
        .ok_or("无效的设备路径")?;
    let dest = shell_quote(path);
    let prefix = format!("{}/.adbtool.", parent.trim_end_matches('/'));
    let template = shell_quote(&format!("{prefix}XXXXXXXX"));
    let prepare = if edit.is_some() {
        format!("[ -f {dest} ] && [ ! -L {dest} ] && [ -w {dest} ] || {{ echo '原文件已移动、为符号链接或不可写' >&2; exit 1; }}; mktemp {template}")
    } else {
        format!("if [ -e {dest} ] || [ -L {dest} ]; then echo '目标已存在' >&2; exit 17; fi; mktemp {template}")
    };
    let temp = adb::shell(target, root, &prepare).await?.checked()?;
    let temp = adb::generated_temp_path(&temp, &prefix)?;
    let quoted = shell_quote(temp);
    let mut stage = None;
    let progress = TransferProgress { window, id, total };
    let result = async {
        let remote = if root {
            let directory = adb::shell(
                target,
                false,
                "mktemp -d /data/local/tmp/adbtool-upload.XXXXXXXX",
            )
            .await?
            .checked()?;
            let directory =
                adb::generated_temp_path(&directory, "/data/local/tmp/adbtool-upload.")?;
            stage = Some(directory.to_owned());
            format!("{directory}/payload")
        } else {
            temp.to_owned()
        };
        push_upload(target, local, &remote, &progress).await?;
        if root {
            adb::output(
                adb::shell_command(
                    target,
                    true,
                    &format!("cat -- {} > {quoted}", shell_quote(&remote)),
                )?,
                Duration::from_secs(120),
            )
            .await?
            .checked()?;
        }
        let size = adb::shell(target, root, &format!("stat -L -c %s {quoted}"))
            .await?
            .checked()?;
        if size.trim().parse::<u64>().ok() != Some(total) {
            return Err("设备端文件大小与本机不一致，请重试。".into());
        }
        let commit = match edit {
            Some(check) => replace_script(&quoted, &dest, check),
            None => rename_script(&quoted, &dest),
        };
        adb::shell(target, root, &commit).await?.checked()?;
        progress.emit(total);
        Ok(())
    }
    .await;
    if let Some(stage) = stage {
        let payload = shell_quote(&format!("{stage}/payload"));
        let stage = shell_quote(&stage);
        let _ = adb::shell(
            target,
            false,
            &format!("rm -f -- {payload}; rmdir -- {stage}"),
        )
        .await;
    }
    if result.is_err() {
        let _ = adb::shell(target, root, &format!("rm -f -- {quoted}")).await;
    }
    result
}

async fn push_upload(
    target: &Target,
    local: &Path,
    remote: &str,
    progress: &TransferProgress<'_>,
) -> Result<(), String> {
    let mut command = adb::command(Some(target))?;
    command.arg("push").arg(local).arg(remote);
    let monitor = async {
        if progress.window.is_some() {
            let stat = format!("stat -L -c %s {}", shell_quote(remote));
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if let Ok(response) = adb::shell(target, false, &stat).await {
                    if let Ok(size) = response.text.trim().parse::<u64>() {
                        progress.emit(size.min(progress.total));
                    }
                }
            }
        }
        std::future::pending::<()>().await
    };
    let result = tokio::select! {
        output = command.output() => output.map_err(adb::process_error)?,
        _ = monitor => unreachable!(),
    };
    adb::Output::from_process(result)
        .checked()
        .map_err(|error| format!("ADB 上传失败 · {error}"))?;
    Ok(())
}

#[tauri::command]
pub async fn preview_file(
    target: Target,
    root: bool,
    path: String,
    limit: usize,
) -> Result<Response, String> {
    if limit == 0 || limit > 16 * 1024 * 1024 {
        return Err("无效的预览范围".into());
    }
    let file = shell_quote(file_path(&path)?);
    // The extra byte lets the viewer distinguish an exact-sized file from a prefix.
    let script = format!("[ -f {file} ] || exit 1; head -c {} {file}", limit + 1);
    let mut command = adb::shell_command(&target, root, &script)?;
    let result = tokio::time::timeout(Duration::from_secs(25), command.output())
        .await
        .map_err(|_| "读取预览超时，请检查设备连接")?
        .map_err(adb::process_error)?;
    if !result.status.success() {
        let error = String::from_utf8_lossy(&result.stderr);
        return Err(if error.trim().is_empty() {
            "无法读取该文件，请检查文件类型和权限".into()
        } else {
            error.trim().to_owned()
        });
    }
    Ok(Response::new(result.stdout))
}

struct DroppedFile {
    file: NamedTempFile,
    size: u64,
    written: std::sync::Mutex<u64>,
}
impl Resource for DroppedFile {}

impl DroppedFile {
    fn append(&self, offset: u64, bytes: &[u8]) -> Result<(), String> {
        let mut written = self.written.lock().map_err(|e| e.to_string())?;
        if *written != offset || bytes.len() as u64 > self.size - *written {
            return Err("拖入文件的分块顺序或大小异常".into());
        }
        self.file
            .as_file()
            .write_all(bytes)
            .map_err(|e| e.to_string())?;
        *written += bytes.len() as u64;
        Ok(())
    }
}

#[tauri::command]
pub fn begin_file_drop(window: WebviewWindow, size: u64) -> Result<u32, String> {
    let file = NamedTempFile::new().map_err(|e| e.to_string())?;
    Ok(window.resources_table().add(DroppedFile {
        file,
        size,
        written: Default::default(),
    }))
}

#[tauri::command]
pub async fn append_file_drop(window: WebviewWindow, request: Request<'_>) -> Result<(), String> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    let rid = header("x-file-id")
        .and_then(|v| v.parse().ok())
        .ok_or("无效的拖入文件编号")?;
    let offset = header("x-file-offset")
        .and_then(|v| v.parse().ok())
        .ok_or("无效的文件偏移量")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("无效的文件分块".into());
    };
    let file = window
        .resources_table()
        .get::<DroppedFile>(rid)
        .map_err(|e| e.to_string())?;
    file.append(offset, bytes)
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum TransferLocal {
    Path(PathBuf),
    Drop { rid: u32 },
}

#[tauri::command]
pub async fn transfer_file(
    window: WebviewWindow,
    id: String,
    mut target: Target,
    root: bool,
    direction: String,
    remote: String,
    local: TransferLocal,
    folder: Option<bool>,
) -> Result<(), String> {
    target.transport_id = None;
    let path = file_path(&remote)?;
    match (direction.as_str(), local) {
        ("download", TransferLocal::Path(local)) => {
            download(
                Some(&window),
                &id,
                &target,
                root,
                path,
                &local,
                folder.unwrap_or(false),
            )
            .await
        }
        ("upload", TransferLocal::Path(local)) => {
            upload(Some(&window), &id, &target, root, path, &local, None).await
        }
        ("upload", TransferLocal::Drop { rid }) => {
            let dropped = window
                .resources_table()
                .get::<DroppedFile>(rid)
                .map_err(|e| e.to_string())?;
            if *dropped.written.lock().map_err(|e| e.to_string())? != dropped.size {
                return Err("拖入的文件尚未读取完整".into());
            }
            upload(
                Some(&window),
                &id,
                &target,
                root,
                path,
                dropped.file.path(),
                None,
            )
            .await
        }
        _ => Err("不支持的传输方向".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_text_in_its_original_encoding() {
        assert_eq!(encode_text("x", "UTF-8", true).unwrap(), b"\xef\xbb\xbfx");
        assert_eq!(encode_text("", "UTF-8", false).unwrap(), b"");
        assert_eq!(
            encode_text("中", "UTF-16LE", true).unwrap(),
            [255, 254, 45, 78]
        );
        assert_eq!(
            encode_text("中", "UTF-16BE", true).unwrap(),
            [254, 255, 78, 45]
        );
        assert_eq!(encode_text("中", "GB18030", false).unwrap(), [0xd6, 0xd0]);
        assert!(encode_text(&"a".repeat(2 * 1024 * 1024 + 1), "UTF-8", false).is_err());
    }

    #[test]
    fn dropped_files_require_ordered_chunks_and_cleanup() {
        let file = NamedTempFile::new().unwrap();
        let path = file.path().to_owned();
        let drop = DroppedFile {
            file,
            size: 4,
            written: Default::default(),
        };
        assert!(drop.append(1, b"x").is_err());
        drop.append(0, b"ab").unwrap();
        assert!(drop.append(0, b"ab").is_err());
        assert!(drop.append(2, b"cde").is_err());
        drop.append(2, b"cd").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abcd");
        std::mem::drop(drop);
        assert!(!path.exists());
    }

    #[test]
    fn download_distinguishes_file_changes_from_incomplete_data() {
        let original =
            RemoteFileStamp::parse("100 2026-11-20 10:00:00.0 7 10\n65735546\n").unwrap();
        let edited = RemoteFileStamp::parse("100 2026-11-20 10:00:01.0 7 10\n65735546\n").unwrap();
        assert!(verify_download(&original, &original, 100).is_ok());
        assert!(verify_download(&original, &original, 95)
            .unwrap_err()
            .contains("数据不完整"));
        assert!(verify_download(&original, &edited, 100)
            .unwrap_err()
            .contains("发生变化"));
        assert!(
            RemoteFileStamp::parse("0 2026-11-20 10:00:00.0 8 5\r\n9fa0\r\n")
                .unwrap()
                .generated
        );
        assert!(
            RemoteFileStamp::parse("4096 2026-11-20 10:00:00.0 8 5\n62656572\n")
                .unwrap()
                .generated
        );
        assert!(
            !RemoteFileStamp::parse("0 2026-11-20 10:00:00.0 8 5\n65735546\n")
                .unwrap()
                .generated
        );
    }

    #[test]
    fn upload_only_accepts_its_own_generated_temporary_path() {
        let prefix = "/sdcard/图 片/.adbtool.";
        assert_eq!(
            adb::generated_temp_path("/sdcard/图 片/.adbtool.zY08AbCd\r\n", prefix).unwrap(),
            "/sdcard/图 片/.adbtool.zY08AbCd"
        );
        assert!(adb::generated_temp_path("/sdcard/图 片/original.txt\n", prefix).is_err());
        assert!(adb::generated_temp_path("/sdcard/图 片/.adbtool.other/x\n", prefix).is_err());
    }

    #[test]
    fn split_apks_archive_only_the_selected_package_files() {
        let paths = [
            "/data/app/A' B/base.apk".into(),
            "/data/app/A' B/split_hires.apk".into(),
        ];
        assert_eq!(
            split_apk_script(&paths).unwrap(),
            "cd -P '/data/app/A'\\'' B' && tar -cf - './base.apk' './split_hires.apk'"
        );
        assert!(split_apk_script(&[paths[0].clone(), "/another/app/base.apk".into()]).is_err());
        assert!(split_apk_script(&[paths[0].clone(), paths[0].clone()]).is_err());
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected Android device and a readable directory"]
    async fn reads_device_directory_without_mutation() {
        let target = Target {
            serial: std::env::var("ADBTOOL_TEST_DEVICE").unwrap(),
            transport_id: None,
            server_port: std::env::var("ADBTOOL_TEST_PORT").unwrap().parse().unwrap(),
        };
        let path = std::env::var("ADBTOOL_TEST_DIRECTORY").unwrap();
        let entries = list_files(target, false, path).await.unwrap();
        assert!(!entries.is_empty());
        assert!(entries.iter().any(|entry| entry.modified.is_some()));
        println!("Read {} entries", entries.len());
    }

    #[test]
    fn parses_batches_without_splitting_names_or_mixing_attributes() {
        let fields = ["fl", "12:3\n45:6", "./猫\n.txt", "./.hidden", "d", "7:8", "./dir", ""];
        let list = parse_entries(&fields.join("\0"), true).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].kind, "dir");
        assert_eq!(list[1].kind, "link");
        assert_eq!(list[1].modified, Some(6));
        assert_eq!(list[2].name, "猫\n.txt");
        assert_eq!(list[2].size, Some(12));
        for bad in ["ff|1:2|./a|./b|", "d|1:2|./..|", "f|1:2|./a/b|", "f|1:2\n2:3|./a|"] {
            assert!(parse_entries(&bad.replace('|', "\0"), true).is_err());
        }
    }

    #[test]
    fn handles_unicode_spaces_and_hidden_names() {
        let input = ["file", "20:10", "猫 01\n.txt", "dir", "43:18", ".配置", ""].join("\0");
        let items = parse_entries(&input, false).unwrap();
        assert_eq!(items[0].name, ".配置");
        assert_eq!(items[1].size, Some(20));
        assert!(parse_entries("file\0truncated", false).is_err());
        assert_eq!(device_path("/sdcard///").unwrap(), "/sdcard");
        assert!(file_path("/sdcard/../outside").is_err());
        assert!(file_path("/").is_err());
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected physical device"]
    async fn file_round_trip_on_connected_device() {
        let target = Target {
            serial: std::env::var("ADBTOOL_TEST_DEVICE").expect("set explicit ADB test target"),
            transport_id: None,
            server_port: std::env::var("ANDROID_ADB_SERVER_PORT")
                .ok()
                .and_then(|port| port.parse().ok())
                .unwrap_or(crate::adb_service::DEFAULT_PORT),
        };
        let directory = adb::shell(
            &target,
            false,
            "mktemp -d /data/local/tmp/adbtool-test.XXXXXXXX",
        )
        .await
        .unwrap()
        .checked()
        .unwrap()
        .trim()
        .to_owned();
        assert!(directory.starts_with("/data/local/tmp/adbtool-test."));
        let operation = async {
            let local = tempfile::tempdir().map_err(|error| error.to_string())?;
            let source = local.path().join("source.dat");
            let download_path = local.path().join("download.dat");
            let fixture = b"adBTool\0\x01\r\n".repeat(110_001);
            std::fs::write(&source, &fixture).map_err(|error| error.to_string())?;
            let remote = format!("{directory}/中文 测试.dat");
            upload(None, "test", &target, false, &remote, &source, None).await?;
            let entries = list_files(target.clone(), false, directory.clone()).await?;
            if entries.len() != 1 || entries[0].name != "中文 测试.dat" {
                return Err("expected the uploaded file in the test directory".to_owned());
            }
            if upload(None, "test", &target, false, &remote, &source, None)
                .await
                .is_ok()
            {
                return Err("upload unexpectedly overwrote a file".to_owned());
            }
            let renamed = format!("{directory}/renamed.dat");
            file_action(
                target.clone(),
                false,
                FileAction::Rename,
                remote,
                Some(renamed.clone()),
            )
            .await?;
            download(
                None,
                "test",
                &target,
                false,
                &renamed,
                &download_path,
                false,
            )
            .await?;
            let output = std::fs::read(download_path).map_err(|error| error.to_string())?;
            if output != fixture {
                return Err("downloaded bytes differ".into());
            }
            let system_file = local.path().join("version");
            let expected = adb::shell(&target, false, "cat -- /proc/version")
                .await?
                .checked()?;
            download(
                None,
                "proc-test",
                &target,
                false,
                "/proc/version",
                &system_file,
                false,
            )
            .await?;
            let version = std::fs::read(system_file).map_err(|error| error.to_string())?;
            assert!(!version.is_empty());
            assert_eq!(version, expected.as_bytes());
            let usage = scan_directory_storage(target.clone(), false, directory.clone()).await?;
            if usage.len() != 1
                || usage[0].name != "renamed.dat"
                || usage[0].partial
                || usage[0].bytes.is_none()
            {
                return Err("expected storage statistics for the uploaded file".into());
            }
            let archive = local.path().join("download.tar");
            download(
                None,
                "archive-test",
                &target,
                false,
                &directory,
                &archive,
                true,
            )
            .await?;
            let output = std::fs::read(archive).map_err(|error| error.to_string())?;
            if !output.windows(fixture.len()).any(|part| part == fixture)
                || !output
                    .windows(b"renamed.dat".len())
                    .any(|part| part == b"renamed.dat")
            {
                return Err("archive did not contain the uploaded file".into());
            }
            Ok::<(), String>(())
        }
        .await;
        adb::shell(
            &target,
            false,
            &format!("rm -r -- {}", shell_quote(&directory)),
        )
        .await
        .unwrap()
        .checked()
        .unwrap();
        operation.unwrap();
    }

    #[test]
    fn storage_entries_keep_partial_results_and_sort_by_size() {
        let input = [
            "dir",
            "8",
            "1",
            "猫\n数据",
            "file",
            "24",
            "0",
            "large.bin",
            "dir",
            "",
            "1",
            ".私有",
            "",
        ]
        .join("\0");
        let items = parse_storage_entries(&input).unwrap();
        assert_eq!(items[0].name, "large.bin");
        assert_eq!(items[0].bytes, Some(24 * 1024));
        assert_eq!(items[1].name, "猫\n数据");
        assert!(items[1].partial);
        assert_eq!(items[2].bytes, None);
    }

    #[test]
    fn never_overwrites_local_files() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("sample.dat");
        save_local(&path, b"old").unwrap();
        assert!(save_local(&path, b"new").is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"old");
    }
}

#[tauri::command]
pub fn save_text(path: PathBuf, text: String) -> Result<(), String> {
    save_local(&path, text.as_bytes())
}

#[tauri::command]
pub fn save_png(path: PathBuf, data: Vec<u8>) -> Result<(), String> {
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("画面未返回有效的 PNG".into());
    }
    save_local(&path, &data)
}
