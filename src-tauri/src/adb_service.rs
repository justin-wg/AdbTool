use std::{
    collections::HashMap,
    env,
    ffi::OsStr,
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    sync::{OnceLock, RwLock},
    time::Duration,
};
#[cfg(not(windows))]
use tauri::path::BaseDirectory;
use tauri::{App, AppHandle, Emitter, Manager};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::Command,
    sync::Mutex,
    task::JoinSet,
    time::timeout,
};

pub const DEFAULT_PORT: u16 = 5037;
const LOCAL: Ipv4Addr = Ipv4Addr::LOCALHOST;
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const ADB_EXE: &str = if cfg!(windows) { "adb.exe" } else { "adb" };
static EXECUTABLE: OnceLock<(PathBuf, bool)> = OnceLock::new();
static SERVICES: RwLock<Vec<u16>> = RwLock::new(Vec::new());
// The discovery lock also protects the port of our optional network-only daemon.
static DISCOVERY: Mutex<Option<u16>> = Mutex::const_new(None);
#[cfg(target_os = "macos")]
static UPGRADE_CHECKED: OnceLock<()> = OnceLock::new();
#[cfg(windows)]
static NETWORK_HINT: OnceLock<PathBuf> = OnceLock::new();

pub fn setup(app: &App) -> tauri::Result<()> {
    #[cfg(windows)]
    if let Ok(dir) = app.path().app_local_data_dir() {
        let _ = NETWORK_HINT.set(dir.join("network-adb.port"));
    }
    if let Some(path) = env::var_os("PATH").as_deref().and_then(adb_in_path) {
        let _ = EXECUTABLE.set((path, true));
        return Ok(());
    }
    #[cfg(windows)]
    let path = {
        let cache = app
            .path()
            .app_local_data_dir()?
            .join("platform-tools")
            .join(env!("CARGO_PKG_VERSION"));
        unpack_windows_adb(&cache)?
    };
    #[cfg(not(windows))]
    let path = {
        let installed = app
            .path()
            .resolve(format!("platform-tools/{ADB_EXE}"), BaseDirectory::Resource)?;
        if cfg!(debug_assertions) && !installed.is_file() {
            development_path()
        } else {
            installed
        }
    };
    let _ = EXECUTABLE.set((path, false));
    Ok(())
}

fn adb_in_path(path: &OsStr) -> Option<PathBuf> {
    env::split_paths(path)
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(ADB_EXE))
        .find(|candidate| {
            let Ok(metadata) = candidate.metadata() else {
                return false;
            };
            if !metadata.is_file() {
                return false;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                metadata.permissions().mode() & 0o111 != 0
            }
            #[cfg(not(unix))]
            true
        })
}

#[cfg(any(windows, test))]
fn unpack_windows_adb(directory: &Path) -> std::io::Result<PathBuf> {
    use std::{fs, io::Write};

    const FILES: [(&str, &[u8]); 4] = [
        (
            "AdbWinApi.dll",
            include_bytes!("../adb-runtime/windows/AdbWinApi.dll"),
        ),
        (
            "AdbWinUsbApi.dll",
            include_bytes!("../adb-runtime/windows/AdbWinUsbApi.dll"),
        ),
        (
            "NOTICE.txt",
            include_bytes!("../adb-runtime/windows/NOTICE.txt"),
        ),
        ("adb.exe", include_bytes!("../adb-runtime/windows/adb.exe")),
    ];
    fs::create_dir_all(directory)?;
    for (name, bytes) in FILES {
        let destination = directory.join(name);
        if fs::read(&destination).is_ok_and(|existing| existing == bytes) {
            continue;
        }
        let mut staged = tempfile::NamedTempFile::new_in(directory)?;
        staged.write_all(bytes)?;
        if let Err(error) = staged.persist(&destination) {
            // Another instance may already have unpacked and opened the executable.
            if !fs::read(&destination).is_ok_and(|existing| existing == bytes) {
                return Err(error.error);
            }
        }
    }
    Ok(directory.join("adb.exe"))
}

fn development_path() -> PathBuf {
    let platform = if cfg!(windows) { "windows" } else { "macos" };
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("adb-runtime")
        .join(platform)
        .join(ADB_EXE)
}

pub fn executable() -> PathBuf {
    EXECUTABLE
        .get()
        .map(|(path, _)| path.clone())
        .unwrap_or_else(development_path)
}

pub fn uses_system_adb() -> bool {
    EXECUTABLE.get().is_some_and(|(_, system)| *system)
}

pub struct ClientVersion {
    pub label: String,
    wire: u16,
}

fn parse_client_version(text: &str) -> Option<ClientVersion> {
    let version = text
        .lines()
        .find_map(|line| line.strip_prefix("Android Debug Bridge version "))?;
    let wire = version.trim().rsplit_once('.')?.1.parse().ok()?;
    let label = text
        .lines()
        .find_map(|line| line.strip_prefix("Version "))
        .unwrap_or(version)
        .trim()
        .to_owned();
    Some(ClientVersion { label, wire })
}

pub async fn client_version() -> Result<&'static ClientVersion, String> {
    static VERSION: tokio::sync::OnceCell<ClientVersion> = tokio::sync::OnceCell::const_new();
    VERSION
        .get_or_try_init(|| async {
            let mut process = crate::adb::client_command();
            process.arg("version");
            let text = crate::adb::output(process, Duration::from_secs(5))
                .await?
                .checked()?;
            parse_client_version(&text).ok_or_else(|| "ADB 未返回有效的版本信息".to_owned())
        })
        .await
}

pub fn preferred_port() -> u16 {
    SERVICES
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .first()
        .copied()
        .unwrap_or(DEFAULT_PORT)
}

pub fn port_is_discovered(port: u16) -> bool {
    SERVICES
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .contains(&port)
}

pub async fn mdns_services() -> Result<Vec<(u16, String)>, String> {
    let mut ports = SERVICES
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    if ports.is_empty() {
        ports = discover()
            .await?
            .into_iter()
            .map(|(port, _)| port)
            .collect();
    }
    let mut lists = Vec::new();
    for port in ports {
        if let Some(text) = request(port, "host:mdns:services").await {
            lists.push((port, text));
        }
    }
    if lists.is_empty() {
        return Err("无法读取 ADB 的局域网发现列表。可尝试刷新，或使用 IP 直连。".into());
    }
    Ok(lists)
}

async fn open_service(port: u16, service: &str) -> Option<TcpStream> {
    let mut socket = TcpStream::connect((LOCAL, port)).await.ok()?;
    socket
        .write_all(format!("{:04x}{service}", service.len()).as_bytes())
        .await
        .ok()?;
    let mut header = [0u8; 4];
    socket.read_exact(&mut header).await.ok()?;
    (&header == b"OKAY").then_some(socket)
}

async fn read_frame(socket: &mut TcpStream) -> Option<String> {
    let mut header = [0u8; 4];
    socket.read_exact(&mut header).await.ok()?;
    let length = u16::from_str_radix(std::str::from_utf8(&header).ok()?, 16).ok()?;
    let mut payload = vec![0; usize::from(length)];
    socket.read_exact(&mut payload).await.ok()?;
    String::from_utf8(payload).ok()
}

pub(crate) async fn request(port: u16, service: &'static str) -> Option<String> {
    timeout(PROBE_TIMEOUT, async {
        let mut socket = open_service(port, service).await?;
        read_frame(&mut socket).await
    })
    .await
    .ok()
    .flatten()
}

// Each local server has its own device stream. The main window still reads a
// complete snapshot so that transports on other ports and mDNS stay in sync.
#[derive(Default)]
pub struct DeviceTrackers(std::sync::Mutex<HashMap<u16, tokio::task::JoinHandle<()>>>);

impl DeviceTrackers {
    pub fn sync(&self, app: &AppHandle, servers: &[(u16, String)]) -> bool {
        let mut tasks = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        tasks.retain(|port, task| {
            let keep = !task.is_finished() && servers.iter().any(|(p, _)| p == port);
            if !keep {
                task.abort();
            }
            keep
        });
        // Until subscriptions are established, use the short polling interval.
        let tracking = !servers.is_empty() && tasks.len() == servers.len();
        for (port, listing) in servers {
            tasks.entry(*port).or_insert_with(|| {
                let app = app.clone();
                let port = *port;
                let initial = listing.clone();
                tokio::spawn(async move {
                    track_devices(port, initial, || {
                        let _ = app.emit_to("main", "adb-devices-changed", ());
                    })
                    .await;
                })
            });
        }
        tracking
    }

    pub fn stop(&self) {
        let mut tasks = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (_, task) in tasks.drain() {
            task.abort();
        }
    }
}

async fn track_devices(port: u16, mut previous: String, changed: impl Fn()) {
    let Ok(Some((mut socket, first))) = timeout(PROBE_TIMEOUT, async {
        let mut socket = open_service(port, "host:track-devices-l").await?;
        let first = read_frame(&mut socket).await?;
        Some((socket, first))
    })
    .await
    else {
        return;
    };
    // ADB sends a full list immediately, then another frame on each change.
    // Idle connections can legitimately stay silent for hours.
    let mut frame = Some(first);
    while let Some(list) = frame {
        if list != previous {
            previous = list;
            changed();
        }
        frame = read_frame(&mut socket).await;
    }
    changed();
}

pub async fn compatible(port: u16) -> bool {
    let Ok(version) = client_version().await else {
        return false;
    };
    request(port, "host:version")
        .await
        .and_then(|version| u16::from_str_radix(version.trim(), 16).ok())
        == Some(version.wire)
}

async fn command_text(program: PathBuf, args: &[&str]) -> String {
    let mut command = Command::new(program);
    command.args(args).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    timeout(Duration::from_secs(2), command.output())
        .await
        .ok()
        .and_then(Result::ok)
        .map(|result| String::from_utf8_lossy(&result.stdout).into_owned())
        .unwrap_or_default()
}

#[cfg(not(windows))]
async fn listener_ports() -> Vec<u16> {
    command_text(
        "/usr/sbin/lsof".into(),
        &["-nP", "-a", "-c", "adb", "-iTCP", "-sTCP:LISTEN", "-Fn"],
    )
    .await
    .lines()
    .filter_map(|line| line.strip_prefix('n')?.rsplit_once(':')?.1.parse().ok())
    .collect()
}

#[cfg(windows)]
async fn listener_ports() -> Vec<u16> {
    let system = env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32");
    let (tasklist, netstat) = tokio::join!(
        command_text(
            system.join("tasklist.exe"),
            &["/FI", "IMAGENAME eq adb.exe", "/FO", "CSV", "/NH"]
        ),
        command_text(system.join("netstat.exe"), &["-a", "-n", "-o", "-p", "TCP"]),
    );
    parse_windows_listeners(&tasklist, &netstat)
}

#[cfg(any(windows, test))]
fn parse_windows_listeners(tasklist: &str, netstat: &str) -> Vec<u16> {
    let pids: Vec<u32> = tasklist
        .lines()
        .filter_map(|line| {
            let mut columns = line.trim().split(',');
            if !columns
                .next()?
                .trim_matches('"')
                .eq_ignore_ascii_case("adb.exe")
            {
                return None;
            }
            columns.next()?.trim_matches('"').parse().ok()
        })
        .collect();
    netstat
        .lines()
        .filter_map(|line| {
            let mut columns = line.split_whitespace();
            if columns.next()? != "TCP" {
                return None;
            }
            let local = columns.next()?;
            let remote = columns.next()?;
            let pid: u32 = columns.last()?.parse().ok()?;
            if remote != "0.0.0.0:0" || !pids.contains(&pid) {
                return None;
            }
            let (address, port) = local.rsplit_once(':')?;
            matches!(address, "127.0.0.1" | "0.0.0.0")
                .then(|| port.parse().ok())
                .flatten()
        })
        .collect()
}

async fn start_server(network_only: bool) -> Result<(u16, String), String> {
    let preferred = if network_only { 0 } else { DEFAULT_PORT };
    let port = TcpListener::bind((LOCAL, preferred))
        .or_else(|_| TcpListener::bind((LOCAL, 0)))
        .and_then(|listener| listener.local_addr())
        .map_err(|error| format!("无法为 ADB 分配本机端口（{error}）"))?
        .port();
    let mut command = crate::adb::client_command();
    // ADB treats a literal 127.0.0.1 in -L as remote. With only a port it binds loopback by default.
    command.args(["-L", &format!("tcp:{port}")]);
    if network_only {
        // Never compete with the regular server for USB or auto-connect other devices.
        command
            .env("ADB_USB", "0")
            .env("ADB_MDNS", "0")
            .env("ADB_MDNS_AUTO_CONNECT", "0")
            .args(["--one-device", "adbtool-network-only"]);
    }
    command.arg("start-server");
    crate::adb::output(command, Duration::from_secs(12))
        .await?
        .checked()?;
    let devices = request(port, "host:devices-l")
        .await
        .ok_or("ADB 已启动，但读取设备列表失败")?;
    #[cfg(windows)]
    if network_only {
        if let Some(path) = NETWORK_HINT.get() {
            if let Some(parent) = path.parent() {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
            let _ = tokio::fs::write(path, port.to_string()).await;
        }
    }
    Ok((port, devices))
}

#[cfg(windows)]
async fn network_server() -> Option<u16> {
    // The daemon can survive an app update. A saved port is only a hint:
    // never treat a regular ADB server that reused the port as our helper.
    let hint = tokio::fs::read_to_string(NETWORK_HINT.get()?).await.ok()?;
    let port = hint.trim().parse::<u16>().ok()?;
    if port == 0 || port == DEFAULT_PORT || !compatible(port).await {
        return None;
    }
    let mut command = crate::adb::client_command();
    command.args(["-H", "127.0.0.1", "-P", &port.to_string(), "server-status"]);
    let status = crate::adb::output(command, Duration::from_secs(2)).await.ok()?.checked().ok()?;
    let disabled = |line| status.lines().any(|s| s.trim() == line);
    (disabled("usb_backend: USB_DISABLED") && disabled("mdns_enabled: false")).then_some(port)
}

#[cfg(target_os = "macos")]
async fn network_server() -> Option<u16> {
    // The ADB daemon outlives the UI. Only reuse a daemon bearing our USB filter.
    let processes = command_text(
        "/usr/bin/pgrep".into(),
        &["-fl", "^adb -L tcp:[0-9]+ .*--one-device adbtool-network-only$"],
    )
    .await;
    for line in processes.lines() {
        let Some(port) = line
            .split_whitespace()
            .nth(3)
            .and_then(|socket| socket.strip_prefix("tcp:"))
            .and_then(|port| port.parse().ok())
        else {
            continue;
        };
        if compatible(port).await {
            return Some(port);
        }
    }
    None
}

#[cfg(any(target_os = "macos", windows))]
pub async fn recovery_port(failed_port: u16) -> Result<Option<u16>, String> {
    // Serialize with discovery and other reconnects so a burst starts at most one daemon.
    let mut cached = DISCOVERY.lock().await;
    let existing = match *cached {
        Some(port) if compatible(port).await => Some(port),
        _ => network_server().await,
    };
    let port = match existing {
        Some(port) if port == failed_port => return Ok(None),
        Some(port) => port,
        None => start_server(true).await?.0,
    };
    *cached = Some(port);
    let mut services = SERVICES
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !services.contains(&port) {
        services.push(port);
    }
    Ok(Some(port))
}

#[cfg(any(target_os = "macos", test))]
fn is_old_bundled_server(status: &str, executable: &Path) -> bool {
    use std::fmt::Write;

    if !status.lines().any(|line| line == "version: \"37.0.1\"") {
        return false;
    }
    // server-status uses protobuf text format, including octal escapes for non-ASCII paths.
    let mut expected = "executable_absolute_path: \"".to_owned();
    for &byte in executable.as_os_str().as_encoded_bytes() {
        match byte {
            b'"' | b'\\' => {
                expected.push('\\');
                expected.push(byte.into());
            }
            b'\n' => expected.push_str("\\n"),
            b'\r' => expected.push_str("\\r"),
            b'\t' => expected.push_str("\\t"),
            b' '..=b'~' => expected.push(byte.into()),
            _ => {
                let _ = write!(expected, "\\{byte:03o}");
            }
        }
    }
    expected.push('"');
    status.lines().any(|line| line == expected)
}

#[cfg(target_os = "macos")]
async fn retire_old_bundled_server(servers: &[(u16, String)]) -> Option<u16> {
    let executable = executable().canonicalize().ok()?;
    for &(port, _) in servers {
        let command = |action| {
            let mut process = crate::adb::client_command();
            process.args(["-H", "127.0.0.1", "-P", &port.to_string(), action]);
            process
        };
        let status = crate::adb::output(command("server-status"), PROBE_TIMEOUT).await;
        if !status.is_ok_and(|status| status.ok && is_old_bundled_server(&status.text, &executable))
        {
            continue;
        }
        if crate::adb::output(command("kill-server"), PROBE_TIMEOUT)
            .await
            .is_ok_and(|result| result.ok)
        {
            return Some(port);
        }
    }
    None
}

fn order_servers(servers: &mut [(u16, String)], network_only: Option<u16>) {
    servers.sort_by_key(|(port, devices)| {
        (Some(*port) == network_only, devices.trim().is_empty(), *port != DEFAULT_PORT, *port)
    });
}

pub async fn discover() -> Result<Vec<(u16, String)>, String> {
    let mut cached = DISCOVERY.lock().await;
    let mut ports = listener_ports().await;
    ports.extend([DEFAULT_PORT, preferred_port()]);
    ports.extend(*cached);
    if let Ok(port) = env::var("ANDROID_ADB_SERVER_PORT")
        .unwrap_or_default()
        .parse::<u16>()
    {
        if port != 0 {
            ports.push(port);
        }
    }
    ports.sort_unstable();
    ports.dedup();
    let mut probes = JoinSet::new();
    for port in ports {
        probes.spawn(async move {
            if !compatible(port).await {
                return None;
            }
            Some((port, request(port, "host:devices-l").await?))
        });
    }
    let mut servers = Vec::new();
    while let Some(result) = probes.join_next().await {
        if let Ok(Some(server)) = result {
            servers.push(server);
        }
    }
    #[cfg(target_os = "macos")]
    let replaced = if !uses_system_adb() && !servers.is_empty() && UPGRADE_CHECKED.set(()).is_ok() {
        retire_old_bundled_server(&servers)
            .await
            .inspect(|old_port| {
                servers.retain(|(port, _)| port != old_port);
            })
            .is_some()
    } else {
        false
    };
    #[cfg(not(target_os = "macos"))]
    let replaced = false;
    *cached = cached.filter(|port| servers.iter().any(|(p, _)| p == port));
    #[cfg(any(target_os = "macos", windows))]
    if cached.is_none() && servers.iter().any(|(port, _)| *port != DEFAULT_PORT) {
        *cached = network_server().await;
    }
    // A surviving network-only daemon cannot take over USB or mDNS pairing.
    if replaced || servers.iter().all(|(port, _)| Some(*port) == *cached) {
        match start_server(false).await {
            Ok(server) => servers.push(server),
            Err(error) if servers.is_empty() => return Err(error),
            Err(_) => {}
        }
    }
    order_servers(&mut servers, *cached);
    *SERVICES
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner) =
        servers.iter().map(|server| server.0).collect();
    Ok(servers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_only_daemon_never_takes_over_pairing_or_usb() {
        let mut servers = [(62000, "wifi device".to_owned()), (DEFAULT_PORT, String::new())];
        order_servers(&mut servers, Some(62000));
        assert_eq!(servers[0].0, DEFAULT_PORT);
        order_servers(&mut servers, None);
        assert_eq!(servers[0].0, 62000);
    }

    #[tokio::test]
    async fn tracker_handles_initial_race_duplicates_empty_frames_and_eof() {
        let listener = tokio::net::TcpListener::bind((LOCAL, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert_eq!(read_frame(&mut socket).await.unwrap(), "host:track-devices-l");
            socket.write_all(b"OKAY").await.unwrap();
            for list in ["a device", "a device", "a offline", "", ""] {
                socket
                    .write_all(format!("{:04x}", list.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(list.as_bytes()).await.unwrap();
            }
        });
        let updates = std::cell::Cell::new(0);
        let tracking = track_devices(port, String::new(), || {
            updates.set(updates.get() + 1);
        });
        timeout(Duration::from_secs(2), tracking).await.unwrap();
        server.await.unwrap();
        assert_eq!(updates.get(), 4);
    }

    #[test]
    fn path_adb_uses_the_first_absolute_executable() {
        let work = tempfile::tempdir().unwrap();
        let missing = work.path().join("missing");
        let invalid = work.path().join("not-a-file");
        std::fs::create_dir_all(invalid.join(ADB_EXE)).unwrap();
        let first = work.path().join("Android SDK 平台工具");
        let second = work.path().join("other");
        for directory in [&first, &second] {
            std::fs::create_dir(directory).unwrap();
            let program = directory.join(ADB_EXE);
            std::fs::write(&program, b"fixture").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let path = env::join_paths([
            Path::new(""),
            Path::new("relative"),
            &missing,
            &invalid,
            &first,
            &second,
        ])
        .unwrap();
        assert_eq!(adb_in_path(&path), Some(first.join(ADB_EXE)));
        let path = env::join_paths([&missing, &invalid]).unwrap();
        assert!(adb_in_path(&path).is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(first.join(ADB_EXE), std::fs::Permissions::from_mode(0o644))
                .unwrap();
            let path = env::join_paths([&first, &second]).unwrap();
            assert_eq!(adb_in_path(&path), Some(second.join(ADB_EXE)));
        }
    }

    #[test]
    fn compatibility_reads_the_wire_version_from_the_selected_client() {
        let current = parse_client_version(
            "Android Debug Bridge version 1.0.41\r\nVersion 37.0.3-16887417\r\n",
        )
        .unwrap();
        assert_eq!(current.wire, 41);
        assert_eq!(current.label, "37.0.3-16887417");
        let older = parse_client_version("Android Debug Bridge version 1.0.39\n").unwrap();
        assert_eq!(older.wire, 39);
        assert_eq!(older.label, "1.0.39");
        assert!(parse_client_version("unrecognized output").is_none());
    }

    #[test]
    fn restores_the_embedded_windows_runtime_in_an_empty_cache() {
        let cache = tempfile::tempdir().unwrap();
        let directory = cache.path().join("版本").join(env!("CARGO_PKG_VERSION"));
        let path = unpack_windows_adb(&directory).unwrap();
        assert_eq!(path, directory.join("adb.exe"));
        let dll = directory.join("AdbWinUsbApi.dll");
        std::fs::write(&dll, b"truncated").unwrap();
        std::fs::remove_file(directory.join("NOTICE.txt")).unwrap();
        assert_eq!(unpack_windows_adb(&directory).unwrap(), path);
        assert_eq!(
            std::fs::read(path).unwrap(),
            include_bytes!("../adb-runtime/windows/adb.exe")
        );
        assert_eq!(
            std::fs::read(dll).unwrap(),
            include_bytes!("../adb-runtime/windows/AdbWinUsbApi.dll")
        );
        assert!(directory.join("AdbWinApi.dll").is_file());
        assert!(directory.join("NOTICE.txt").is_file());
    }

    #[test]
    fn upgrade_only_retires_the_exact_older_bundled_executable() {
        let path = Path::new("/Applications/ADB 工具集.app/Contents/Resources/platform-tools/adb");
        let status = concat!(
            "version: \"37.0.1\"\n",
            "executable_absolute_path: \"/Applications/ADB \\345\\267\\245\\345\\205\\267\\351\\233\\206.app/Contents/Resources/platform-tools/adb\"\n",
        );
        assert!(is_old_bundled_server(status, path));
        assert!(!is_old_bundled_server(
            status,
            Path::new("/usr/local/bin/adb")
        ));
        assert!(!is_old_bundled_server(
            &status.replace("37.0.1", "37.0.3"),
            path
        ));
        assert!(!is_old_bundled_server(
            &status.replace("/Applications/", "/Users/Work/"),
            path
        ));
    }

    #[test]
    fn windows_discovery_only_uses_local_listeners_owned_by_adb() {
        let jobs = "\"adb.exe\",\"42\",\"Console\",\"1\",\"10,500 K\"\r\n\"tool.exe\",\"9\",\"Console\",\"1\",\"1 K\"";
        let tcp = "TCP 127.0.0.1:5046 0.0.0.0:0 LISTENING 42\nTCP 0.0.0.0:5037 0.0.0.0:0 LISTENING 9\nTCP 127.0.0.1:49800 127.0.0.1:5046 ESTABLISHED 42\nTCP 192.168.1.9:5555 0.0.0.0:0 LISTENING 42";
        assert_eq!(parse_windows_listeners(jobs, tcp), vec![5046]);
    }
}
