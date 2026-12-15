use crate::adb_service;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    path::PathBuf,
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

const SHORT: Duration = Duration::from_secs(12);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Target {
    pub serial: String,
    pub transport_id: Option<u32>,
    pub server_port: u16,
}

impl Target {
    pub fn validate(&self) -> Result<(), String> {
        if self.serial.is_empty()
            || self.serial.len() > 512
            || self.serial.chars().any(char::is_control)
        {
            return Err("无效的设备序列号".into());
        }
        if !cfg!(test) && !adb_service::port_is_discovered(self.server_port) {
            return Err("设备所在的 ADB 服务已断开，请刷新设备列表".into());
        }
        Ok(())
    }

    fn arguments(&self) -> [String; 2] {
        match self.transport_id {
            Some(id) => ["-t".to_owned(), id.to_string()],
            None => ["-s".to_owned(), self.serial.clone()],
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Device {
    target: Target,
    name: String,
    state: String,
    connection: &'static str,
    endpoint: Option<String>,
    product: Option<String>,
}

pub fn client_command() -> Command {
    let mut command = Command::new(adb_service::executable());
    command.env_remove("ADB_SERVER_SOCKET");
    command.kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command
}

fn command_at_port(port: u16) -> Command {
    let mut command = client_command();
    command.args(["-H", "127.0.0.1", "-P", &port.to_string()]);
    command
}

pub fn command(target: Option<&Target>) -> Result<Command, String> {
    let port = target.map_or_else(adb_service::preferred_port, |target| target.server_port);
    let mut command = command_at_port(port);
    if let Some(target) = target {
        target.validate()?;
        command.args(target.arguments());
    }
    Ok(command)
}

#[derive(Clone, Debug, Serialize)]
pub struct Output {
    pub ok: bool,
    pub text: String,
    pub error: String,
}

impl Output {
    pub fn from_process(output: std::process::Output) -> Self {
        Self {
            ok: output.status.success(),
            text: String::from_utf8_lossy(&output.stdout).into_owned(),
            error: String::from_utf8_lossy(&output.stderr).into_owned(),
        }
    }

    pub fn checked(self) -> Result<String, String> {
        if self.ok {
            Ok(self.text)
        } else {
            let message = if self.error.trim().is_empty() {
                self.text
            } else {
                self.error
            };
            Err(if message.trim().is_empty() {
                "ADB 命令执行失败".into()
            } else {
                message.trim().into()
            })
        }
    }
}

pub fn process_error(error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::NotFound {
        format!(
            "找不到 ADB 可执行文件 · {}",
            adb_service::executable().display()
        )
    } else {
        error.to_string()
    }
}

pub async fn output(mut command: Command, limit: Duration) -> Result<Output, String> {
    let result = timeout(limit, command.output())
        .await
        .map_err(|_| "ADB 响应超时，请检查设备连接".to_owned())?
        .map_err(process_error)?;
    Ok(Output::from_process(result))
}

pub async fn adb(target: Option<&Target>, arguments: &[&str]) -> Result<Output, String> {
    let mut process = command(target)?;
    process.args(arguments);
    output(process, SHORT).await
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(crate) fn generated_temp_path<'a>(output: &'a str, prefix: &str) -> Result<&'a str, String> {
    let path = output.trim_end_matches(['\r', '\n']);
    if path.len() <= 4096
        && path.strip_prefix(prefix).is_some_and(|suffix| {
            suffix.len() == 8 && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
    {
        Ok(path)
    } else {
        Err("设备未返回有效的临时路径".into())
    }
}

pub fn shell_command(target: &Target, root: bool, script: &str) -> Result<Command, String> {
    let mut process = command(Some(target))?;
    process.args(["shell", "-n", "-T"]);
    if root {
        process.arg(format!("su -c {}", shell_quote(script)));
    } else {
        process.arg(script);
    }
    Ok(process)
}

pub async fn shell(target: &Target, root: bool, script: &str) -> Result<Output, String> {
    output(shell_command(target, root, script)?, SHORT).await
}

fn parse_devices(text: &str, server_port: u16) -> Vec<Device> {
    text.lines()
        .filter_map(|line| {
            if line.starts_with("List of devices") || line.starts_with('*') {
                return None;
            }
            let mut columns = line.split_whitespace();
            let serial = columns.next()?.to_owned();
            let state = columns.next()?;
            if ![
                "device",
                "unauthorized",
                "offline",
                "recovery",
                "sideload",
                "bootloader",
                "no",
                "connecting",
            ]
            .contains(&state)
            {
                return None;
            }
            let attributes: Vec<_> = columns.collect();
            let attribute = |prefix| {
                attributes
                    .iter()
                    .find_map(|value| value.strip_prefix(prefix))
            };
            let connection = if serial.starts_with("emulator-") {
                "模拟器"
            } else if attribute("usb:").is_some() {
                "USB"
            } else if serial.contains(':') || serial.contains("._adb") {
                "Wi-Fi"
            } else {
                "USB"
            };
            Some(Device {
                endpoint: serial
                    .parse::<SocketAddr>()
                    .ok()
                    .map(|address| address.to_string()),
                name: attribute("model:")
                    .map(|value| value.replace('_', " "))
                    .unwrap_or_else(|| serial.clone()),
                target: Target {
                    serial,
                    transport_id: attribute("transport_id:").and_then(|id| id.parse().ok()),
                    server_port,
                },
                state: if state == "no" {
                    "no permissions".to_owned()
                } else {
                    state.to_owned()
                },
                product: attribute("product:").map(str::to_owned),
                connection,
            })
        })
        .collect()
}

#[derive(Serialize)]
pub struct Devices {
    devices: Vec<Device>,
    tracking: bool,
    adb_version: String,
    adb_path: PathBuf,
    adb_from_path: bool,
    server_port: u16,
}

fn attach_mdns_endpoints(devices: &mut [Device], port: u16, text: &str) {
    for service in parse_mdns_services(text, port).filter(|s| s.kind != "pair") {
        let kind = if service.kind == "wireless" {
            "_adb-tls-connect._tcp"
        } else {
            "_adb._tcp"
        };
        let serial = format!("{}.{kind}", service.name);
        for d in devices.iter_mut().filter(|d| {
            d.target.server_port == port
                && d.target
                    .serial
                    .trim_end_matches('.')
                    .trim_end_matches(".local")
                    == serial
        }) {
            d.endpoint = Some(service.address.clone());
        }
    }
}

#[tauri::command]
pub async fn devices(
    app: tauri::AppHandle,
    trackers: tauri::State<'_, adb_service::DeviceTrackers>,
) -> Result<Devices, String> {
    let adb_version = adb_service::client_version().await?.label.clone();
    let servers = adb_service::discover().await?;
    let tracking = trackers.sync(&app, &servers);
    let mut devices: Vec<_> = servers
        .into_iter()
        .flat_map(|(port, list)| parse_devices(&list, port))
        .collect();
    if devices
        .iter()
        .any(|d| d.connection == "Wi-Fi" && d.target.serial.contains("._adb"))
    {
        if let Ok(lists) = adb_service::mdns_services().await {
            for (port, text) in lists {
                attach_mdns_endpoints(&mut devices, port, &text);
            }
        }
    }
    let mut lookups = tokio::task::JoinSet::new();
    for (index, device) in devices.iter().enumerate() {
        if device.connection == "Wi-Fi"
            && device.endpoint.is_none()
            && !device.target.serial.contains("._adb")
        {
            let serial = device.target.serial.clone();
            lookups.spawn(async move {
                let address = timeout(Duration::from_millis(600), tokio::net::lookup_host(serial))
                    .await
                    .ok()?
                    .ok()?
                    .next()?;
                Some((index, address.to_string()))
            });
        }
    }
    while let Some(result) = lookups.join_next().await {
        if let Ok(Some((index, address))) = result {
            devices[index].endpoint = Some(address);
        }
    }
    Ok(Devices {
        devices,
        tracking,
        adb_version,
        adb_path: adb_service::executable(),
        adb_from_path: adb_service::uses_system_adb(),
        server_port: adb_service::preferred_port(),
    })
}

fn validate_endpoint(endpoint: &str) -> Result<(), String> {
    let Some((host, port)) = endpoint.rsplit_once(':') else {
        return Err("请输入主机和端口，例如 192.168.1.32:5555".into());
    };
    let valid_host = !host.is_empty()
        && endpoint.len() <= 255
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-.[]:%_".contains(&b))
        && !host.starts_with('-');
    if !valid_host || port.parse::<u16>().unwrap_or_default() == 0 {
        return Err("地址或端口无效".into());
    }
    Ok(())
}

#[derive(Serialize)]
pub struct LanService {
    name: String,
    address: String,
    kind: &'static str,
    server_port: u16,
}

fn parse_mdns_services(text: &str, server_port: u16) -> impl Iterator<Item = LanService> + '_ {
    text.lines().filter_map(move |line| {
        let mut fields = line.split_whitespace().rev();
        let address = fields.next()?.parse::<SocketAddr>().ok()?;
        if address.port() == 0 || address.ip().is_unspecified() || address.ip().is_multicast() {
            return None;
        }
        let service = fields
            .next()?
            .trim_end_matches('.')
            .trim_end_matches(".local");
        let kind = match service {
            "_adb-tls-pairing._tcp" => "pair",
            "_adb-tls-connect._tcp" => "wireless",
            "_adb._tcp" => "legacy",
            _ => return None,
        };
        let name = fields.rev().collect::<Vec<_>>().join(" ");
        // Android Studio's QR-code pairing advertises a service that requires a different code.
        if name.is_empty()
            || name.len() > 255
            || name.chars().any(char::is_control)
            || (kind == "pair" && name.starts_with("studio-"))
        {
            return None;
        }
        Some(LanService {
            name,
            address: address.to_string(),
            kind,
            server_port,
        })
    })
}

#[cfg(any(target_os = "macos", windows))]
fn native_services() -> Result<String, String> {
    extern "C" {
        #[cfg_attr(windows, link_name = "adbtool_windows_mdns")]
        #[cfg_attr(target_os = "macos", link_name = "adbtool_bonjour")]
        fn browse(out: *mut u8, capacity: usize) -> i32;
    }
    let mut buffer = vec![0u8; 128 * 1024];
    // SAFETY: both helpers bound writes by capacity and detach the buffer
    // from all callbacks before returning to this blocking worker.
    let length = unsafe { browse(buffer.as_mut_ptr(), buffer.len()) };
    match length {
        #[cfg(target_os = "macos")]
        -65570 | -65571 => Err("请在「系统设置 → 隐私与安全性 → 本地网络」中允许 ADB 工具集访问局域网。".into()),
        #[cfg(target_os = "macos")]
        n if n < 0 => Err(format!("Bonjour 局域网发现失败（{n}），可使用 IP 直连。")),
        #[cfg(windows)]
        n if n < 0 => Err(format!("Windows 局域网发现失败（{}），可使用 IP 直连。", std::io::Error::from_raw_os_error(-n))),
        n => Ok(String::from_utf8_lossy(&buffer[..n as usize]).into_owned()),
    }
}

fn merge_lan_services(lists: Vec<(u16, String)>) -> Vec<LanService> {
    let mut seen = HashSet::new();
    let mut services = Vec::new();
    for (port, text) in lists {
        services.extend(
            parse_mdns_services(&text, port)
                .filter(|service| seen.insert((service.kind, service.address.clone()))),
        );
    }
    services.sort_by(|a, b| {
        (a.kind != "pair", &a.name, &a.address).cmp(&(b.kind != "pair", &b.name, &b.address))
    });
    services
}

#[tauri::command]
pub async fn list_lan_devices() -> Result<Vec<LanService>, String> {
    #[cfg(not(any(target_os = "macos", windows)))]
    return adb_service::mdns_services().await.map(merge_lan_services);

    #[cfg(any(target_os = "macos", windows))]
    {
        // ADB may omit legacy _adb._tcp even when it reports TLS services.
        // Only the discovery dialog requests this extra DNS-SD snapshot.
        let (adb, native) = tokio::join!(
            adb_service::mdns_services(),
            tokio::task::spawn_blocking(native_services)
        );
        let native = native.map_err(|e| e.to_string()).and_then(|result| result);
        let mut lists = match adb {
            Ok(lists) => lists,
            Err(error) => {
                // A server without mDNS support can still connect by IP.
                let port = adb_service::preferred_port();
                if !adb_service::port_is_discovered(port) || !adb_service::compatible(port).await {
                    return Err(error);
                }
                let services = merge_lan_services(vec![(port, native?)]);
                if services.is_empty() {
                    return Err(error);
                }
                return Ok(services);
            }
        };
        match native {
            Ok(text) => {
                // Keep the originating ADB server for records it already knew.
                lists.push((adb_service::preferred_port(), text));
                Ok(merge_lan_services(lists))
            }
            Err(error) => {
                let services = merge_lan_services(lists);
                if services.is_empty() {
                    return Err(error);
                }
                Ok(services)
            }
        }
    }
}

fn listed_wireless_target(target: &Target, listing: &str) -> bool {
    parse_devices(listing, target.server_port)
        .iter()
        .any(|device| {
            device.connection == "Wi-Fi"
                && device.target.serial == target.serial
                && device.target.transport_id == target.transport_id
        })
}

#[tauri::command]
pub async fn disconnect_device(target: Target) -> Result<(), String> {
    target.validate()?;
    let listing = adb_service::request(target.server_port, "host:devices-l")
        .await
        .ok_or("无法核对当前 ADB 连接，请刷新设备列表")?;
    if !listed_wireless_target(&target, &listing) {
        return Err("此 Wi-Fi 连接已变更，请刷新设备列表".into());
    }
    let mut process = command_at_port(target.server_port);
    process.args(["disconnect", &target.serial]);
    let text = output(process, SHORT).await?.checked()?;
    if !text.trim_start().starts_with("disconnected ") {
        return Err(if text.trim().is_empty() {
            "ADB 未确认断开连接".into()
        } else {
            text.trim().into()
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn connect_device(
    address: String,
    pairing_code: Option<String>,
    server_port: Option<u16>,
) -> Result<String, String> {
    validate_endpoint(&address)?;
    let port = server_port.unwrap_or_else(adb_service::preferred_port);
    if server_port.is_some()
        && (!adb_service::port_is_discovered(port) || !adb_service::compatible(port).await)
    {
        return Err("此发现条目所用的本机 ADB 服务已断开，请刷新后重试。".into());
    }
    if let Some(code) = pairing_code {
        if code.len() != 6 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err("请输入六位无线配对码".into());
        }
        let mut child = command_at_port(port)
            .args(["pair", &address])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(process_error)?;
        let mut stdin = child.stdin.take().ok_or("无法打开 adb 输入")?;
        stdin
            .write_all(format!("{code}\n").as_bytes())
            .await
            .map_err(process_error)?;
        drop(stdin);
        let result = timeout(Duration::from_secs(30), child.wait_with_output())
            .await
            .map_err(|_| "配对超时，请重新获取设备上的配对码".to_owned())?
            .map_err(process_error)?;
        let text = Output::from_process(result).checked()?;
        if !text.contains("Successfully paired") {
            return Err(text.trim().to_owned());
        }
        Ok("配对成功。设备会通过 mDNS 自动连接，也可使用无线调试页的连接地址进行 IP 直连。".into())
    } else {
        let result = connect_at(port, &address).await;
        #[cfg(any(target_os = "macos", windows))]
        if let Err(error) = &result {
            if let Some(endpoint) = route_failure(error, &address) {
                return recover_connection(port, endpoint, error).await;
            }
        }
        result
    }
}

// Retry only a verified, reachable endpoint. Never replay pairing codes,
// restart the shared server, or recurse on a failed second attempt.
#[cfg(any(target_os = "macos", windows))]
async fn recover_connection(port: u16, endpoint: SocketAddr, error: &str) -> Result<String, String> {
    let probe = tokio::net::TcpStream::connect(endpoint);
    if !matches!(timeout(Duration::from_secs(2), probe).await, Ok(Ok(_))) {
        #[cfg(target_os = "macos")]
        let hint = "请检查设备地址、网络连接和 macOS「系统设置 → 隐私与安全性 → 本地网络」权限。";
        #[cfg(windows)]
        let hint = "请核对设备上的无线调试地址和端口，并检查 Windows 网络连接、VPN 路由和防火墙设置。";
        return Err(format!("{error}\n{hint}"));
    }
    match adb_service::recovery_port(port).await {
        Ok(Some(retry)) => connect_at(retry, &endpoint.to_string()).await,
        Ok(None) => Err(error.to_owned()),
        Err(reason) => Err(format!("{error}\n无法启动独立 ADB 服务：{reason}")),
    }
}

async fn connect_at(port: u16, address: &str) -> Result<String, String> {
    let mut process = command_at_port(port);
    process.args(["connect", address]);
    let text = output(process, SHORT).await?.checked()?;
    if text.lines().any(|line| {
        line.starts_with("connected to ") || line.starts_with("already connected to ")
    }) {
        Ok("连接成功".into())
    } else if text.trim().is_empty() {
        Err("连接失败".into())
    } else {
        Err(text.trim().into())
    }
}

#[cfg(any(target_os = "macos", windows, test))]
fn route_failure(error: &str, address: &str) -> Option<SocketAddr> {
    // Windows localizes the message but ADB includes the numeric error code.
    // Match the diagnostic only, never a device port such as :10065.
    let message = error.to_ascii_lowercase();
    if !["no route to host", "network is unreachable", "unreachable network",
         "unreachable host", "(10051)", "(10065)", "(1231)", "(1232)"]
        .iter().any(|reason| message.contains(reason)) {
        return None;
    }
    let endpoint = address.parse::<SocketAddr>().ok()?;
    let ip = endpoint.ip();
    (!ip.is_unspecified() && !ip.is_multicast() && !ip.is_loopback() && endpoint.port() != 0)
        .then_some(endpoint)
}

#[derive(Serialize)]
pub struct Section {
    key: &'static str,
    source: &'static str,
    result: Output,
}

#[derive(Serialize)]
pub struct DeviceInfo {
    permission: &'static str,
    su_available: bool,
    sections: Vec<Section>,
}

const INFO: [(&str, &str); 12] = [
    ("properties", "getprop"),
    ("battery", "dumpsys battery"),
    ("size", "wm size"),
    ("density", "wm density"),
    ("storage", "df -k"),
    ("memory", "cat /proc/meminfo"),
    ("cpu", "cat /proc/cpuinfo"),
    ("network", "ip addr"),
    ("routes", "ip route show table all || ip route"),
    ("kernel", "uname -a"),
    ("packages", "pm list packages -f"),
    ("display", "dumpsys display"),
];
const ROOT_INFO: [(&str, &str); 3] = [
    ("private", "ls -ld /data/user/0 /data/data /data/system"),
    ("mounts", "cat /proc/mounts"),
    ("processes", "ps -A"),
];

fn uid_is_root(text: &str) -> bool {
    text.split_whitespace()
        .any(|part| part == "0" || part == "uid=0(root)" || part == "uid=0")
}

#[tauri::command]
pub async fn check_root(target: Target) -> Result<bool, String> {
    let text = shell(&target, true, "id -u").await?.checked()?;
    Ok(uid_is_root(&text))
}

#[tauri::command]
pub async fn device_info(target: Target, use_su: bool) -> Result<DeviceInfo, String> {
    let identity = shell(&target, false, "id -u").await?.checked()?;
    let native_root = uid_is_root(&identity);
    let su_available = !native_root
        && shell(&target, false, "command -v su")
            .await
            .is_ok_and(|result| result.ok);
    let su_root =
        !native_root && use_su && su_available && check_root(target.clone()).await.unwrap_or(false);
    let mut queries = tokio::task::JoinSet::new();
    for (index, (key, source)) in INFO
        .into_iter()
        .chain(ROOT_INFO.into_iter().filter(|_| native_root || su_root))
        .enumerate()
    {
        let target = target.clone();
        queries.spawn(async move {
            let result = shell(&target, su_root, source)
                .await
                .unwrap_or_else(|error| Output {
                    ok: false,
                    text: String::new(),
                    error,
                });
            (
                index,
                Section {
                    key,
                    source,
                    result,
                },
            )
        });
    }
    let mut results = Vec::new();
    while let Some(result) = queries.join_next().await {
        results.push(result.map_err(|error| error.to_string())?);
    }
    results.sort_by_key(|(index, _)| *index);
    Ok(DeviceInfo {
        permission: if native_root {
            "adbd"
        } else if su_root {
            "su"
        } else {
            "shell"
        },
        su_available,
        sections: results.into_iter().map(|(_, section)| section).collect(),
    })
}

pub fn validate_package(package: &str) -> Result<(), String> {
    if package.len() <= 255
        && package.contains('.')
        && package.split('.').all(|part| {
            !part.is_empty()
                && part.as_bytes()[0].is_ascii_alphabetic()
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
    {
        Ok(())
    } else {
        Err("无效的 Android 包名".into())
    }
}

#[derive(Serialize)]
pub struct App {
    package: String,
    component: Option<String>,
    system: bool,
    user_id: u32,
    enabled: bool,
    can_toggle: bool,
}

pub(crate) async fn current_android_user(target: &Target) -> Result<u32, String> {
    let user = shell(target, false, "am get-current-user")
        .await?
        .checked()?;
    user.trim()
        .parse()
        .map_err(|_| "无法确定设备当前的 Android 用户".into())
}

fn parse_apps(packages: &str, third_party: &str, launchers: &str, user_id: u32) -> Vec<App> {
    let users: std::collections::HashSet<_> = third_party
        .lines()
        .filter_map(|line| line.trim().strip_prefix("package:"))
        .collect();
    let mut activities = std::collections::HashMap::new();
    for line in launchers.lines().map(str::trim) {
        if let Some((package, activity)) = line.split_once('/') {
            if validate_package(package).is_ok()
                && activity
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._$".contains(&byte))
            {
                activities.entry(package).or_insert(line);
            }
        }
    }
    let mut list: Vec<_> = packages
        .lines()
        .filter_map(|line| {
            let package = line.trim().strip_prefix("package:")?;
            // Android itself has the single-segment package name "android".
            if package != "android" && validate_package(package).is_err() {
                return None;
            }
            Some(App {
                package: package.to_owned(),
                component: activities.get(package).map(|s| s.to_string()),
                system: !users.contains(package),
                user_id,
                enabled: true,
                can_toggle: false,
            })
        })
        .collect();
    list.sort_by(|a, b| {
        a.component
            .is_none()
            .cmp(&b.component.is_none())
            .then(a.package.cmp(&b.package))
    });
    list
}

#[tauri::command]
pub async fn installed_apps(mut target: Target) -> Result<Vec<App>, String> {
    target.transport_id = None;
    let user = current_android_user(&target).await?;
    let list = format!("pm list packages --user {user}");
    let third_party = format!("pm list packages --user {user} -3");
    let launchers = format!("cmd package query-activities --user {user} --query-flags 512 --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER");
    let disabled = format!("pm list packages --user {user} -d");
    let homes = format!("cmd package query-activities --user {user} --query-flags 512 --brief -a android.intent.action.MAIN -c android.intent.category.HOME");
    let keyboard = format!("settings --user {user} get secure default_input_method");
    let (packages, users, launchers, disabled, homes, keyboard) = tokio::join!(
        shell(&target, false, &list),
        shell(&target, false, &third_party),
        shell(&target, false, &launchers),
        shell(&target, false, &disabled),
        shell(&target, false, &homes),
        shell(&target, false, &keyboard),
    );
    let mut apps = parse_apps(
        &packages?.checked()?,
        &users?.checked()?,
        &launchers?.checked()?,
        user,
    );
    let disabled = disabled?.checked()?;
    let disabled: std::collections::HashSet<_> = disabled
        .lines()
        .filter_map(|line| line.trim().strip_prefix("package:"))
        .collect();
    let homes = homes.and_then(Output::checked);
    let keyboard = keyboard.and_then(Output::checked);
    for app in &mut apps {
        app.enabled = !disabled.contains(app.package.as_str());
        if let (Ok(homes), Ok(keyboard)) = (&homes, &keyboard) {
            app.can_toggle = app.system
                && app.component.is_some()
                && system_app_can_toggle(&app.package, homes, keyboard);
        }
    }
    Ok(apps)
}

fn system_app_can_toggle(package: &str, homes: &str, keyboard: &str) -> bool {
    !matches!(
        package,
        "android"
            | "com.android.systemui"
            | "com.android.settings"
            | "com.android.shell"
            | "com.android.permissioncontroller"
            | "com.google.android.permissioncontroller"
            | "com.android.packageinstaller"
            | "com.google.android.packageinstaller"
    ) && !homes.lines().chain(keyboard.lines()).any(|line| {
        line.trim()
            .split_once('/')
            .is_some_and(|(name, _)| name == package)
    })
}

#[derive(Serialize)]
pub struct AppMetadata {
    label: Option<String>,
    png: Option<String>,
    version_name: Option<String>,
    version_code: Option<String>,
    first_install_time: Option<u64>,
    last_update_time: Option<u64>,
    min_sdk: Option<u32>,
    target_sdk: Option<u32>,
}

fn parse_app_metadata(text: &str) -> HashMap<String, AppMetadata> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let package = fields.next()?;
            if package != "android" && validate_package(package).is_err() {
                return None;
            }
            let read_text = |field: &str| {
                let field = field.trim();
                (!field.is_empty() && field.len() <= 4096 && !field.chars().any(char::is_control))
                    .then(|| field.to_owned())
            };
            let label = read_text(fields.next()?).filter(|label| label != package);
            let png = fields.next()?;
            let png = (png.len() <= 24_000
                && png.starts_with("iVBORw0KGgo")
                && png
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"+/=".contains(&byte)))
            .then(|| png.to_owned());
            let version_name = fields.next().and_then(read_text);
            let version_code = fields
                .next()
                .and_then(|value| value.parse::<u64>().ok())
                .map(|code| code.to_string());
            let timestamp = |value: &str| {
                value
                    .parse::<u64>()
                    .ok()
                    .filter(|value| (1..=8_640_000_000_000_000).contains(value))
            };
            let first_install_time = fields.next().and_then(timestamp);
            let last_update_time = fields.next().and_then(timestamp);
            let sdk = |value: &str| value.parse::<u32>().ok().filter(|value| *value > 0);
            let min_sdk = fields.next().and_then(sdk);
            let target_sdk = fields.next().and_then(sdk);
            (label.is_some()
                || png.is_some()
                || version_name.is_some()
                || version_code.is_some()
                || first_install_time.is_some()
                || last_update_time.is_some()
                || min_sdk.is_some()
                || target_sdk.is_some())
            .then(|| {
                (
                    package.to_owned(),
                    AppMetadata {
                        label,
                        png,
                        version_name,
                        version_code,
                        first_install_time,
                        last_update_time,
                        min_sdk,
                        target_sdk,
                    },
                )
            })
        })
        .collect()
}

#[tauri::command]
pub async fn installed_app_metadata(
    mut target: Target,
) -> Result<HashMap<String, AppMetadata>, String> {
    target.transport_id = None;
    let user = current_android_user(&target).await?;
    let metadata = app_helper(&target, false, "InstalledAppIcons", &[&user.to_string()]).await?;
    Ok(parse_app_metadata(&metadata))
}

#[tauri::command]
pub async fn installed_app_icons(
    target: Target,
    user: u32,
    packages: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    if packages.is_empty() || packages.len() > 64 {
        return Err("图标请求数量无效".into());
    }
    let user = user.to_string();
    let mut args = vec![user.as_str()];
    for package in &packages {
        if package != "android" {
            validate_package(package)?;
        }
        args.push(package);
    }
    let data = app_helper(&target, false, "InstalledAppIcons", &args).await?;
    Ok(parse_app_metadata(&data)
        .into_iter()
        .filter_map(|(name, info)| info.png.map(|png| (name, png)))
        .collect())
}

pub(crate) async fn app_helper(
    target: &Target,
    use_su: bool,
    class: &str,
    args: &[&str],
) -> Result<String, String> {
    const PREFIX: &str = "/data/local/tmp/adbtool-icons.";
    let seconds = if args.first() == Some(&"--all") || class == "InstalledServices" {
        120
    } else {
        60
    };
    let args = args
        .iter()
        .map(|arg| shell_quote(arg))
        .collect::<Vec<_>>()
        .join(" ");
    let local =
        tempfile::tempdir().map_err(|error| format!("无法准备应用信息读取程序 · {error}"))?;
    let jar = local.path().join("icons.jar");
    tokio::fs::write(&jar, include_bytes!("../assets/installed-app-icons.jar"))
        .await
        .map_err(|error| format!("无法准备应用信息读取程序 · {error}"))?;
    let directory = shell(
        target,
        false,
        &format!("umask 077; mktemp -d {PREFIX}XXXXXXXX"),
    )
    .await
    .and_then(Output::checked)
    .map_err(|error| format!("无法创建设备端临时目录 · {error}"))?;
    let directory = generated_temp_path(&directory, PREFIX)?;
    let remote = format!("{directory}/icons.jar");
    let quoted = shell_quote(&remote);

    let result = async {
        let mut push = command(Some(target))?;
        push.arg("push").arg(&jar).arg(&remote);
        output(push, Duration::from_secs(30))
            .await
            .and_then(Output::checked)
            .map_err(|error| format!("应用信息读取程序上传失败 · {error}"))?;

        let script =
            format!("chmod 400 {quoted} && CLASSPATH={quoted} app_process / {class} {args}");
        let mut runner = shell_command(target, use_su, &script)?;
        let result = timeout(Duration::from_secs(seconds), runner.output())
            .await
            .map_err(|_| "设备读取应用信息超时，请检查连接后重试".to_owned())?
            .map_err(process_error)?;
        let exit_code = result.status.code();
        Output::from_process(result)
            .checked()
            .map_err(|error| match exit_code {
                Some(134) => format!("Android 应用信息读取进程中止（退出码 134） · {error}"),
                Some(code) => format!("应用信息读取失败（退出码 {code}） · {error}"),
                None => format!("ADB 进程异常结束 · {error}"),
            })
    }
    .await;
    let _ = shell(
        target,
        false,
        &format!("rm -f -- {quoted}; rmdir -- {}", shell_quote(directory)),
    )
    .await;
    result
}

#[derive(Serialize)]
pub struct AppStorage {
    app_bytes: Option<u64>,
    data_bytes: Option<u64>,
    cache_bytes: Option<u64>,
    total_bytes: Option<u64>,
    apk_bytes: Option<u64>,
    warning: Option<String>,
}

fn parse_app_storage(text: &str) -> Result<AppStorage, String> {
    text.lines()
        .find_map(|line| line.strip_prefix("storage\t"))
        .and_then(parse_storage_sizes)
        .ok_or_else(|| "设备未返回可用的应用空间统计".into())
}

fn parse_storage_sizes(row: &str) -> Option<AppStorage> {
    let mut sizes = row.split('\t').map(|size| size.parse::<u64>().ok());
    let app = sizes.next()??;
    let data = sizes.next()??;
    let cache = sizes.next()??;
    Some(AppStorage {
        app_bytes: Some(app),
        data_bytes: Some(data.checked_sub(cache)?),
        cache_bytes: Some(cache),
        total_bytes: Some(app.checked_add(data)?),
        apk_bytes: None,
        warning: None,
    })
}

#[derive(Serialize)]
pub struct AppUsage {
    package: String,
    label: String,
    #[serde(flatten)]
    storage: AppStorage,
}

#[derive(Serialize)]
pub struct AppUsageScan {
    items: Vec<AppUsage>,
    scanned: usize,
    user_id: u32,
}

#[tauri::command]
pub async fn scan_app_storage(mut target: Target, use_su: bool) -> Result<AppUsageScan, String> {
    target.transport_id = None;
    let user_id = current_android_user(&target).await?;
    let user = user_id.to_string();
    let args = ["--all", user.as_str()];
    let result = match app_helper(&target, false, "InstalledAppStorage", &args).await {
        Err(_) if use_su => app_helper(&target, true, "InstalledAppStorage", &args).await?,
        other => other?,
    };
    let scanned = result
        .lines()
        .find_map(|line| line.strip_prefix("scanned\t"))
        .and_then(|count| count.parse().ok())
        .ok_or("设备未返回可用的应用统计")?;
    let mut items: Vec<_> = result
        .lines()
        .filter_map(|line| {
            let (package, fields) = line.strip_prefix("app\t")?.split_once('\t')?;
            let (label, sizes) = fields.split_once('\t')?;
            if package != "android" && validate_package(package).is_err() {
                return None;
            }
            Some(AppUsage {
                package: package.to_owned(),
                label: label.to_owned(),
                storage: parse_storage_sizes(sizes)?,
            })
        })
        .collect();
    items.sort_by(|a, b| {
        b.storage
            .total_bytes
            .cmp(&a.storage.total_bytes)
            .then(a.package.cmp(&b.package))
    });
    Ok(AppUsageScan {
        items,
        scanned,
        user_id,
    })
}

pub(crate) async fn apk_paths(
    target: &Target,
    package: &str,
    user: u32,
) -> Result<Vec<String>, String> {
    validate_package(package)?;
    let paths = shell(
        target,
        false,
        &format!("pm path --user {user} {}", shell_quote(package)),
    )
    .await?
    .checked()?;
    let apks: Vec<String> = paths
        .lines()
        .filter_map(|line| line.strip_prefix("package:"))
        .map(str::to_owned)
        .collect();
    if apks.is_empty() {
        return Err("设备未提供该应用的 APK 路径".into());
    }
    if apks
        .iter()
        .any(|path| !path.starts_with('/') || !path.ends_with(".apk") || path.contains('\0'))
    {
        return Err("设备返回了无效的 APK 路径".into());
    }
    Ok(apks)
}

#[tauri::command]
pub async fn app_has_split_apks(
    mut target: Target,
    package: String,
    user_id: u32,
) -> Result<bool, String> {
    target.transport_id = None;
    Ok(apk_paths(&target, &package, user_id).await?.len() > 1)
}

async fn package_apk_bytes(target: &Target, package: &str, user: u32, use_su: bool) -> Option<u64> {
    let paths = apk_paths(target, package, user).await.ok()?;
    let apks: Vec<_> = paths.iter().map(|path| shell_quote(path)).collect();
    let sizes = shell(target, use_su, &format!("stat -c %s {}", apks.join(" ")))
        .await
        .ok()?
        .checked()
        .ok()?;
    if sizes.lines().count() != apks.len() {
        return None;
    }
    sizes.lines().try_fold(0u64, |total, size| {
        total.checked_add(size.trim().parse().ok()?)
    })
}

#[tauri::command]
pub async fn app_storage(
    mut target: Target,
    package: String,
    user_id: u32,
    use_su: bool,
) -> Result<AppStorage, String> {
    target.transport_id = None;
    if package != "android" {
        validate_package(&package)?;
    }
    let user = user_id.to_string();
    let args = [package.as_str(), user.as_str()];
    let mut result = app_helper(&target, false, "InstalledAppStorage", &args)
        .await
        .and_then(|text| parse_app_storage(&text));
    if result.is_err() && use_su {
        result = app_helper(&target, true, "InstalledAppStorage", &args)
            .await
            .and_then(|text| parse_app_storage(&text));
    }
    match result {
        Ok(stats) => Ok(stats),
        Err(warning) => Ok(AppStorage {
            app_bytes: None,
            data_bytes: None,
            cache_bytes: None,
            total_bytes: None,
            apk_bytes: package_apk_bytes(&target, &package, user_id, use_su).await,
            warning: Some(warning),
        }),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UninstallMode {
    KeepData,
    RemoveData,
}

fn uninstall_script(package: &str, user_id: u32, mode: UninstallMode) -> Result<String, String> {
    validate_package(package)?;
    let data_flag = match mode {
        UninstallMode::KeepData => " -k",
        UninstallMode::RemoveData => "",
    };
    Ok(format!(
        "pm uninstall --user {user_id}{data_flag} {}",
        shell_quote(package)
    ))
}

#[tauri::command]
pub async fn uninstall_app(
    mut target: Target,
    package: String,
    user_id: u32,
    mode: UninstallMode,
) -> Result<(), String> {
    let script = uninstall_script(&package, user_id, mode)?;
    // Transport IDs may change when an ADB server restarts. Use the device serial for removal.
    target.transport_id = None;
    if current_android_user(&target).await? != user_id {
        return Err("设备当前的 Android 用户已变化，请刷新应用列表后重试".into());
    }
    let third_party = shell(
        &target,
        false,
        &format!(
            "pm list packages --user {user_id} -3 {}",
            shell_quote(&package)
        ),
    )
    .await?
    .checked()?;
    if !third_party
        .lines()
        .any(|line| line.trim().strip_prefix("package:") == Some(&package))
    {
        return Err("仅可卸载此用户安装的第三方应用".into());
    }
    let response = output(
        shell_command(&target, false, &script)?,
        Duration::from_secs(60),
    )
    .await?;
    require_pm_success(response, "设备未确认卸载成功")
}

fn require_pm_success(response: Output, fallback: &str) -> Result<(), String> {
    let response = response.checked()?;
    if response.lines().any(|line| line.trim() == "Success") {
        Ok(())
    } else {
        Err(if response.trim().is_empty() {
            fallback.into()
        } else {
            response.trim().into()
        })
    }
}

fn clear_app_data_script(package: &str, user_id: u32) -> Result<String, String> {
    if package == "android" {
        return Err("Android 系统框架的数据不可清除".into());
    }
    validate_package(package)?;
    Ok(format!(
        "pm clear --user {user_id} {}",
        shell_quote(package)
    ))
}

#[tauri::command]
pub async fn clear_app_data(
    mut target: Target,
    package: String,
    user_id: u32,
) -> Result<(), String> {
    let script = clear_app_data_script(&package, user_id)?;
    target.transport_id = None;
    if current_android_user(&target).await? != user_id {
        return Err("设备当前的 Android 用户已变化，请刷新列表后重试".into());
    }
    let response = output(
        shell_command(&target, false, &script)?,
        Duration::from_secs(60),
    )
    .await?;
    require_pm_success(response, "设备未确认清除成功")
        .map_err(|error| format!("清除应用数据失败 · {error}"))
}

#[tauri::command]
pub async fn set_system_app_enabled(
    mut target: Target,
    package: String,
    user_id: u32,
    enabled: bool,
) -> Result<(), String> {
    validate_package(&package)?;
    target.transport_id = None;
    let app = installed_apps(target.clone())
        .await?
        .into_iter()
        .find(|app| app.user_id == user_id && app.package == package)
        .ok_or("应用或 Android 用户已变更，请刷新列表")?;
    if !app.can_toggle {
        return Err("此系统应用的启停操作不可用".into());
    }
    if app.enabled == enabled {
        return Ok(());
    }
    let action = if enabled { "enable" } else { "disable-user" };
    let response = shell(
        &target,
        false,
        &format!("pm {action} --user {user_id} {}", shell_quote(&package)),
    )
    .await?
    .checked()?;
    let expected = if enabled { "enabled" } else { "disabled-user" };
    if response
        .lines()
        .any(|line| line.trim().ends_with(&format!("new state: {expected}")))
    {
        Ok(())
    } else {
        Err(if response.trim().is_empty() {
            "设备未确认应用状态".into()
        } else {
            response.trim().into()
        })
    }
}

#[tauri::command]
pub async fn launch_app(target: Target, component: String) -> Result<(), String> {
    let (package, activity) = component.split_once('/').ok_or("应用没有可启动的入口")?;
    validate_package(package)?;
    if activity.is_empty()
        || !activity
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._$".contains(&byte))
    {
        return Err("无效的 Android Activity".into());
    }
    let result = shell(
        &target,
        false,
        &format!("am start -n {}", shell_quote(&component)),
    )
    .await?
    .checked()?;
    if result
        .lines()
        .any(|line| line.starts_with("Error") || line.starts_with("Exception"))
    {
        Err(result)
    } else {
        Ok(())
    }
}

pub(crate) async fn install_apk(
    target: Target,
    path: PathBuf,
    replace: bool,
) -> Result<String, String> {
    if !path.is_file()
        || !path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("apk"))
    {
        return Err("请选择一个有效的 APK 文件".into());
    }
    let mut process = command(Some(&target))?;
    process.arg("install");
    if replace {
        process.arg("-r");
    } else {
        // Older package managers require -r to replace; newer ones expose -R to forbid it.
        let help = shell(&target, false, "pm help").await?;
        let help = format!("{}\n{}", help.text, help.error);
        let legacy = help.lines().any(|line| {
            line.trim_start()
                .strip_prefix("-r:")
                .is_some_and(|arg| arg.contains("replace") || arg.contains("reinstall"))
        });
        if !legacy || help.lines().any(|l| l.trim_start().starts_with("-R:")) {
            process.arg("-R");
        }
    }
    process.arg(path);
    let result = output(process, Duration::from_secs(300)).await?.checked();
    match result {
        Ok(text) if text.lines().any(|line| line.trim() == "Success") => Ok("APK 已安装".into()),
        Ok(text) | Err(text) => Err(apk_install_error(text.trim())),
    }
}

fn apk_install_error(message: &str) -> String {
    if message.contains("INSTALL_FAILED_UPDATE_INCOMPATIBLE")
        && message.to_ascii_lowercase().contains("signature")
    {
        format!("{message}\nAndroid 拒绝了签名不一致的更新。请改用同签名的 APK；如确需更换普通应用的签名，请先备份数据、卸载原应用，再安装。")
    } else {
        message.to_owned()
    }
}

#[tauri::command]
pub async fn android_key(target: Target, key: u16) -> Result<(), String> {
    if ![3, 4, 24, 25, 26, 82, 187, 223, 224].contains(&key) {
        return Err("不支持的系统按键".into());
    }
    shell(&target, false, &format!("input keyevent {key}"))
        .await?
        .checked()?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PowerAction {
    Shutdown,
    Reboot,
}

#[tauri::command]
pub async fn device_power(
    mut target: Target,
    action: PowerAction,
    use_su: bool,
) -> Result<(), String> {
    target.transport_id = None;
    match action {
        PowerAction::Reboot => {
            adb(Some(&target), &["reboot"]).await?.checked()?;
        }
        PowerAction::Shutdown => {
            let result = output(
                shell_command(&target, use_su, "svc power shutdown")?,
                Duration::from_secs(45),
            )
            .await?;
            let error = result.error.trim().to_owned();
            result.checked()?;
            if !error.is_empty() {
                return Err(error);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn capture_screen(target: Target, path: PathBuf) -> Result<(), String> {
    let mut process = command(Some(&target))?;
    process.args(["exec-out", "screencap", "-p"]);
    let captured = timeout(SHORT, process.output())
        .await
        .map_err(|_| "截图超时")?
        .map_err(process_error)?;
    if !captured.status.success() || !captured.stdout.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("设备未返回可用的 PNG 截图".into());
    }
    crate::files::save_local(&path, &captured.stdout)
}

#[tauri::command]
pub async fn check_commands(
    target: Target,
) -> Result<std::collections::BTreeMap<&'static str, bool>, String> {
    let tools = [
        "getprop",
        "dumpsys",
        "wm",
        "pm",
        "am",
        "input",
        "ip",
        "df",
        "logcat",
        "screencap",
        "cmd",
    ];
    let probe = format!("for tool in {}; do command -v \"$tool\" >/dev/null 2>&1 && printf '%s\\n' \"$tool\"; done; true", tools.join(" "));
    let result = shell(&target, false, &probe).await?.checked()?;
    Ok(tools
        .into_iter()
        .map(|tool| (tool, result.lines().any(|line| line.trim() == tool)))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_disconnect_the_exact_wireless_transport() {
        let listing = "192.0.2.5:5555 device transport_id:7\nadb-unit._adb-tls-connect._tcp device transport_id:8\nusb:123 device usb:1-1 transport_id:9\nemulator-5554 device transport_id:10";
        let devices = parse_devices(listing, 5038);
        for (index, device) in devices.iter().enumerate() {
            assert_eq!(listed_wireless_target(&device.target, listing), index < 2);
        }
        let mut replaced = devices[0].target.clone();
        replaced.transport_id = Some(12);
        assert!(!listed_wireless_target(&replaced, listing));
    }

    #[test]
    fn wifi_sidebar_uses_connect_service_on_its_own_server() {
        let serial = "adb-phone._adb-tls-connect._tcp.local.";
        let mut list = parse_devices(&format!("{serial} device transport_id:1"), 5037);
        list.extend(parse_devices(
            &format!("{serial} device transport_id:2"),
            5040,
        ));
        attach_mdns_endpoints(&mut list, 5040, "adb-phone _adb-tls-pairing._tcp 192.0.2.7:1234\nadb-phone _adb-tls-connect._tcp [fd00::2]:37377");
        assert!(list[0].endpoint.is_none());
        assert_eq!(list[1].endpoint.as_deref(), Some("[fd00::2]:37377"));
    }

    #[test]
    fn signature_rejection_preserves_the_android_error() {
        let conflict =
            "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package signatures do not match]";
        let shown = apk_install_error(conflict);
        assert!(shown.starts_with(conflict) && shown.contains("先备份"));
        let other = "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]";
        assert_eq!(apk_install_error(other), other);
    }

    #[test]
    fn route_retry_requires_an_unreachable_ip_endpoint() {
        let error = "failed to connect to '192.0.2.8:5555': No route to host";
        let address = "192.0.2.8:5555";
        assert_eq!(route_failure(error, address), Some(address.parse().unwrap()));
        for reason in ["无法访问主机。 (10065)", "Network is unreachable (10051)",
                       "网络位置无法访问。 (1231)", "Host unreachable (1232)"] {
            assert_eq!(route_failure(reason, address), Some(address.parse().unwrap()));
        }
        for other in ["Connection refused (10061)", "failed to authenticate",
                      "Operation timed out (10060)", "192.0.2.8:10065 refused"] {
            assert_eq!(route_failure(other, address), None);
        }
        for other in ["host:5555", "0.0.0.0:5555", "127.0.0.1:5037", "[ff02::1]:5555", "192.0.2.8:0"] {
            assert_eq!(route_failure(error, other), None);
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires an authorized, advertising test device and a running shared ADB server"]
    async fn windows_native_discovery_and_recovery() {
        let address = std::env::var("ADBTOOL_TEST_ADDRESS").unwrap();
        let port = adb_service::DEFAULT_PORT;
        assert!(adb_service::compatible(port).await);
        let native = native_services().unwrap();
        let found = merge_lan_services(vec![(port, String::new()), (port, native)]);
        assert_eq!(found.iter().filter(|s| s.address == address).count(), 1);
        println!("Windows DNS-SD alone: {} distinct entries", found.len());
        let initial = adb_service::request(port, "host:devices-l").await.unwrap();
        assert!(!initial.contains(&address), "choose a disconnected test device");
        let error = "failed to connect: 无法访问目标主机。 (10065)";
        let endpoint = route_failure(error, &address).unwrap();
        // A fresh test process has no user-level helper hint. Create only
        // a dedicated network daemon and stop that daemon at the end.
        let (a, b) = tokio::join!(adb_service::recovery_port(port), adb_service::recovery_port(port));
        let helper = a.unwrap().unwrap();
        assert_ne!(helper, port);
        assert_eq!(b.unwrap(), Some(helper));
        assert!(adb_service::request(helper, "host:devices-l").await.unwrap().trim().is_empty());
        let result = recover_connection(port, endpoint, error).await;
        let mut process = command_at_port(helper);
        process.args(["-s", &address, "get-state"]);
        let state = output(process, SHORT).await.and_then(Output::checked);
        let mut stop = command_at_port(helper);
        stop.arg("kill-server");
        output(stop, SHORT).await.unwrap().checked().unwrap();
        result.unwrap();
        assert_eq!(state.unwrap().trim(), "device");
        assert_eq!(adb_service::request(port, "host:devices-l").await.unwrap(), initial);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires an authorized test device and an ADB server with a broken route"]
    async fn macos_route_recovery_on_device() {
        let address = std::env::var("ADBTOOL_TEST_ADDRESS").unwrap();
        let port = adb_service::DEFAULT_PORT;
        adb_service::discover().await.unwrap();
        let error = connect_at(port, &address).await.unwrap_err();
        assert!(route_failure(&error, &address).is_some());
        connect_device(address.clone(), None, Some(port)).await.unwrap();
        let (a, b) = tokio::join!(adb_service::recovery_port(port), adb_service::recovery_port(port));
        let retry = a.unwrap().unwrap();
        assert_eq!(b.unwrap(), Some(retry));
        assert_ne!(retry, port);
        assert_eq!(adb_service::recovery_port(retry).await.unwrap(), None);
        let servers = adb_service::discover().await.unwrap();
        assert!(servers.iter().any(|(p, _)| *p == port));
        let mut process = command_at_port(retry);
        process.args(["-s", &address, "get-state"]);
        let state = output(process, SHORT).await.unwrap().checked().unwrap();
        assert_eq!(state.trim(), "device");
        println!("Verified route recovery on ADB port {retry}");
    }

    #[test]
    fn discovery_merges_interfaces_and_preserves_pairing_and_adb_server() {
        let adb = "adb-one _adb-tls-connect._tcp 192.0.2.8:45001\n";
        let bonjour = "adb-one _adb-tls-connect._tcp. 192.0.2.8:45001\n\
            adb-one _adb-tls-pairing._tcp. 192.0.2.8:36002\n\
            adb-tv _adb._tcp. 192.0.2.12:5555\n\
            adb-tv _adb._tcp. 192.0.2.12:5555\n";
        let devices = merge_lan_services(vec![(5050, adb.into()), (5037, bonjour.into())]);
        assert_eq!(devices.len(), 3);
        assert_eq!(devices[0].kind, "pair");
        assert_eq!(devices[0].address, "192.0.2.8:36002");
        assert_eq!(devices[1].server_port, 5050);
        assert_eq!(devices[2].kind, "legacy");
        assert_eq!(devices[2].server_port, 5037);
        let fallback = merge_lan_services(vec![(5037, String::new()), (5037, bonjour.into())]);
        assert_eq!(fallback.len(), 3);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "requires a running ADB server and an Android device advertising on the LAN"]
    async fn macos_lan_discovery_with_real_advertisements() {
        let port = adb_service::preferred_port();
        assert!(adb_service::compatible(port).await);
        let adb = adb_service::request(port, "host:mdns:services")
            .await
            .unwrap();
        let count = parse_mdns_services(&adb, port).count();
        let services = list_lan_devices().await.unwrap();
        println!("ADB alone: {count}, discovery dialog: {}", services.len());
        assert!(!services.is_empty());
        for service in &services {
            assert!(adb_service::port_is_discovered(service.server_port));
            validate_endpoint(&service.address).unwrap();
        }
    }

    #[test]
    fn mdns_separates_pairing_and_connection_addresses() {
        let payload = "List of discovered mdns services\r\n\
            我的 Pixel 8\t_adb-tls-connect._tcp.\t192.168.86.38:33015\r\n\
            adb-abc\t_adb-tls-pairing._tcp.local.\t192.168.86.38:33861\n\
            studio-qr\t_adb-tls-pairing._tcp\t192.168.86.39:55861\n\
            adb-old\t_adb._tcp\t[fe80::1%4]:5555\n\
            printer\t_ipp._tcp\t192.168.86.50:631\n\
            bad\t_adb._tcp\t192.168.86.50:0\n\
            bad\t_adb._tcp\t--flag:5555";
        let items: Vec<_> = parse_mdns_services(payload, 5046).collect();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].name, "我的 Pixel 8");
        assert_eq!(
            (items[0].kind, items[0].address.as_str()),
            ("wireless", "192.168.86.38:33015")
        );
        assert_eq!(
            (
                items[1].kind,
                items[1].address.as_str(),
                items[1].server_port
            ),
            ("pair", "192.168.86.38:33861", 5046)
        );
        assert_eq!(
            (items[2].kind, items[2].address.as_str()),
            ("legacy", "[fe80::1%4]:5555")
        );
    }

    #[test]
    fn devices_preserve_transport_and_authorization() {
        let input = "List of devices attached\nabc device usb:1 model:Pixel_8 transport_id:3\n192.168.0.3:5555 offline transport_id:4\nphone unauthorized usb:2\n";
        let devices = parse_devices(input, 5046);
        assert_eq!(devices[0].name, "Pixel 8");
        assert_eq!(devices[0].target.arguments(), ["-t", "3"]);
        let command = command(Some(&devices[0].target)).unwrap();
        let args: Vec<_> = command.as_std().get_args().collect();
        assert_eq!(args, ["-H", "127.0.0.1", "-P", "5046", "-t", "3"]);
        assert_eq!(devices[1].connection, "Wi-Fi");
        assert_eq!(devices[2].state, "unauthorized");
    }

    #[test]
    fn app_metadata_keeps_names_and_icons_independently() {
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
        let rows = format!("com.android.settings\t 设置 \t{png}\r\nandroid\t\t{png}\ncom.tencent.mm\t微信\tPHN2Zw==\ninvalid key\t无效\t{png}\ncom.example.bad\tcom.example.bad\t{png}<svg>\n");
        let data = parse_app_metadata(&rows);
        assert_eq!(data.len(), 3);
        assert_eq!(data["com.android.settings"].label.as_deref(), Some("设置"));
        assert_eq!(data["android"].png.as_deref(), Some(png));
        assert_eq!(data["com.tencent.mm"].label.as_deref(), Some("微信"));
        assert_eq!(data["com.tencent.mm"].png, None);
    }

    #[test]
    fn app_metadata_keeps_versions_without_icons_and_preserves_long_codes() {
        let rows = concat!(
            "com.example.demo\t\t\t2.4.0 beta\t9007199254740993\t1700000000000\t1701000000000\t23\t35\r\n",
            "com.example.partial\tName\t\t\t-1\t0\t8640000000000001\t0\tinvalid\n",
        );
        let data = parse_app_metadata(rows);
        let full = &data["com.example.demo"];
        assert!(full.label.is_none());
        assert!(full.png.is_none());
        assert_eq!(full.version_name.as_deref(), Some("2.4.0 beta"));
        assert_eq!(full.version_code.as_deref(), Some("9007199254740993"));
        assert_eq!(full.first_install_time, Some(1700000000000));
        assert_eq!(full.last_update_time, Some(1701000000000));
        assert_eq!(full.min_sdk, Some(23));
        assert_eq!(full.target_sdk, Some(35));
        let partial = &data["com.example.partial"];
        assert!(partial.version_code.is_none());
        assert!(partial.first_install_time.is_none() && partial.last_update_time.is_none());
        assert!(partial.min_sdk.is_none() && partial.target_sdk.is_none());
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected Android device with Settings"]
    async fn app_helper_queries_connected_device() {
        let target = Target {
            serial: std::env::var("ADBTOOL_TEST_DEVICE").unwrap(),
            transport_id: None,
            server_port: std::env::var("ADBTOOL_TEST_PORT").unwrap().parse().unwrap(),
        };
        let package = "com.android.settings";
        let metadata = installed_app_metadata(target.clone()).await.unwrap();
        assert!(metadata[package].label.is_some());
        assert!(metadata[package].png.is_none());
        let user = current_android_user(&target).await.unwrap();
        let icons = installed_app_icons(target.clone(), user, vec![package.into()])
            .await
            .unwrap();
        assert!(icons.contains_key(package));
        assert!(metadata[package].version_code.is_some());
        assert!(metadata[package].target_sdk.is_some());
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected Android device with storage statistics"]
    async fn app_helper_queries_storage_and_services() {
        let target = Target {
            serial: std::env::var("ADBTOOL_TEST_DEVICE").unwrap(),
            transport_id: None,
            server_port: std::env::var("ADBTOOL_TEST_PORT").unwrap().parse().unwrap(),
        };
        let package = "com.android.settings";
        let scan = scan_app_storage(target.clone(), false).await.unwrap();
        assert!(scan.scanned > 0);
        assert!(scan
            .items
            .iter()
            .any(|item| item.package == package
                && item.storage.total_bytes.is_some_and(|size| size > 0)));
        let single = app_storage(target.clone(), package.into(), scan.user_id, false)
            .await
            .unwrap();
        assert!(
            single.app_bytes.is_some_and(|size| size > 0),
            "{:?}",
            single.warning
        );

        let services = app_helper(
            &target,
            false,
            "InstalledServices",
            &[&scan.user_id.to_string()],
        )
        .await
        .unwrap();
        assert!(services.starts_with("installed-services\n"));
        assert!(services.lines().count() > 1);
    }

    #[test]
    fn shell_words_cannot_add_commands() {
        assert_eq!(shell_quote("猫's; $(pwd)"), "'猫'\\''s; $(pwd)'");
        assert!(validate_package("go.example.app").is_ok());
        assert!(validate_package("bad.app;whoami").is_err());
        assert!(validate_endpoint("[fe80::1]:5555").is_ok());
        assert!(validate_endpoint("-a:5555").is_err());
    }

    #[test]
    fn storage_counts_cache_once_and_rejects_invalid_sizes() {
        let stats = parse_app_storage("storage\t100\t50\t15\r\n").unwrap();
        assert_eq!(stats.app_bytes, Some(100));
        assert_eq!(stats.data_bytes, Some(35));
        assert_eq!(stats.cache_bytes, Some(15));
        assert_eq!(stats.total_bytes, Some(150));
        assert!(parse_app_storage("storage\t100\t5\t15").is_err());
    }

    #[test]
    fn uninstall_scopes_the_user_and_only_keeps_data_when_requested() {
        assert_eq!(
            uninstall_script("com.example.app", 10, UninstallMode::KeepData).unwrap(),
            "pm uninstall --user 10 -k 'com.example.app'"
        );
        assert_eq!(
            uninstall_script("com.example.app", 10, UninstallMode::RemoveData).unwrap(),
            "pm uninstall --user 10 'com.example.app'"
        );
        assert!(uninstall_script("com.example.app; id", 0, UninstallMode::RemoveData).is_err());
    }

    #[test]
    fn clear_uses_the_selected_user_and_requires_success() {
        assert_eq!(
            clear_app_data_script("com.example.app", 12).unwrap(),
            "pm clear --user 12 'com.example.app'"
        );
        assert!(clear_app_data_script("android", 12).is_err());
        assert!(clear_app_data_script("com.example.app; id", 12).is_err());
        let output = |ok, text: &str| Output {
            ok,
            text: text.into(),
            error: String::new(),
        };
        assert!(require_pm_success(output(true, "Success\r\n"), "missing").is_ok());
        assert!(require_pm_success(output(true, "Failed\n"), "missing").is_err());
        assert!(require_pm_success(output(false, "Success\n"), "missing").is_err());
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected Android device with the disposable data marker"]
    async fn clear_preserves_the_installed_fixture() {
        let target = Target {
            serial: std::env::var("ADBTOOL_TEST_DEVICE").unwrap(),
            transport_id: None,
            server_port: std::env::var("ADBTOOL_TEST_PORT").unwrap().parse().unwrap(),
        };
        let package = "dev.adbtool.servicesfixturev018";
        let user = current_android_user(&target).await.unwrap();
        let marker = format!("run-as {package} cat files/adbtool-clear-fixture");
        assert_eq!(
            shell(&target, false, &marker)
                .await
                .unwrap()
                .checked()
                .unwrap()
                .trim(),
            "disposable-adbtool-test"
        );
        assert!(clear_app_data(target.clone(), package.into(), user + 1)
            .await
            .is_err());
        assert!(shell(&target, false, &marker).await.unwrap().ok);
        let apk_before = apk_paths(&target, package, user).await.unwrap();
        let scan = scan_app_storage(target.clone(), false).await.unwrap();
        assert_eq!(scan.user_id, user);
        assert!(scan.items.iter().any(|item| item.package == package));
        clear_app_data(target.clone(), package.into(), user)
            .await
            .unwrap();
        assert_eq!(apk_paths(&target, package, user).await.unwrap(), apk_before);
        assert!(!shell(&target, false, &marker).await.unwrap().ok);
    }

    #[test]
    fn protected_system_apps_cannot_be_toggled() {
        let homes = "Activity #0:\n com.android.launcher/.Home";
        let keyboard = "com.example.ime/.Keyboard\n";
        assert!(!system_app_can_toggle(
            "com.android.settings",
            homes,
            keyboard
        ));
        assert!(!system_app_can_toggle(
            "com.android.launcher",
            homes,
            keyboard
        ));
        assert!(!system_app_can_toggle("com.example.ime", homes, keyboard));
        assert!(system_app_can_toggle(
            "com.android.example",
            homes,
            keyboard
        ));
    }
}

#[tauri::command]
pub async fn command_reference(target: Option<Target>, source: String) -> Result<String, String> {
    if source == "desktop" {
        return adb(None, &["--help"]).await?.checked();
    }
    let target = target.ok_or("请先连接设备")?;
    let script = match source.as_str() {
        "services" => "cmd -l",
        "packages" => "cmd package help",
        "activity" => "cmd activity help",
        _ => return Err("未知的指令参考来源".into()),
    };
    let result = shell(&target, false, script).await?;
    if result.ok || !result.text.trim().is_empty() {
        Ok(result.text)
    } else {
        result.checked()
    }
}
