#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod adb;
mod adb_service;
mod apk;
mod apk_device;
mod bridge;
mod files;
mod recording;
mod services;
mod updates;
mod window_size;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::{webview::PageLoadEvent, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, Window};

static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);
const SCREEN_MIRROR_PREFIX: &str = "mirror-screen-";

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
struct FrameSize {
    width: u32,
    height: u32,
}

impl FrameSize {
    fn valid(self) -> bool {
        (1..=32768).contains(&self.width) && (1..=32768).contains(&self.height)
    }

    fn parse(value: &str) -> Option<Self> {
        let (width, height) = value.trim().split_once('x')?;
        let size = Self {
            width: width.parse().ok()?,
            height: height.parse().ok()?,
        };
        size.valid().then_some(size)
    }
}

fn current_display_size(text: &str) -> Option<FrameSize> {
    let mut default_display = false;
    let mut physical = None;
    let mut override_size = None;
    for line in text.lines().map(str::trim) {
        if let Some(id) = line.strip_prefix("Display: mDisplayId=") {
            default_display = id.split_whitespace().next() == Some("0");
        }
        if default_display {
            if let Some(size) = line
                .split_whitespace()
                .find_map(|field| FrameSize::parse(field.strip_prefix("cur=")?))
            {
                return Some(size);
            }
        }
        if let Some(size) = line.strip_prefix("Physical size:") {
            physical = FrameSize::parse(size);
        }
        if let Some(size) = line.strip_prefix("Override size:") {
            override_size = FrameSize::parse(size);
        }
    }
    override_size.or(physical)
}

async fn read_display_size(target: &adb::Target) -> Option<FrameSize> {
    let query = adb::shell_command(target, false, "dumpsys -t 2 window displays; wm size").ok()?;
    let result = adb::output(query, Duration::from_secs(4)).await.ok()?;
    current_display_size(&result.text)
}

fn mirror_inner_size(frame: FrameSize, work_width: f64, work_height: f64) -> (f64, f64) {
    let available_width = (work_width - 48.0).clamp(160.0, 1055.0);
    let available_height = (work_height - 64.0).clamp(160.0, 802.0);
    let (width, height) = (f64::from(frame.width), f64::from(frame.height));
    let scale = (available_width / width).min(available_height / height);
    (
        (width * scale).round().max(1.0),
        (height * scale).round().max(1.0),
    )
}

fn is_screen_mirror(label: &str) -> bool {
    label.strip_prefix(SCREEN_MIRROR_PREFIX).is_some_and(|id| {
        id.len() == 36
            && id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    })
}

#[tauri::command]
fn reveal_startup_window(window: Window) -> Result<(), String> {
    if window.label() == "main" && !window.is_visible().map_err(|error| error.to_string())? {
        window.show().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn open_mirror(
    window: Window,
    target: adb::Target,
    device_name: String,
    package: Option<String>,
    title: String,
    popup_label: Option<String>,
    frame_size: Option<FrameSize>,
) -> Result<(), String> {
    target.validate()?;
    if let Some(package) = &package {
        adb::validate_package(package)?;
    }
    let (width, height, min_width, min_height) = if let Some(label) = &popup_label {
        if window.label() != "main" || package.is_some() || !is_screen_mirror(label) {
            return Err("无效的镜像窗口".into());
        }
        let frame = match frame_size.filter(|frame| frame.valid()) {
            Some(frame) => Some(frame),
            None => read_display_size(&target).await,
        };
        let work = window
            .current_monitor()
            .ok()
            .flatten()
            .map(|monitor| {
                let area = monitor
                    .work_area()
                    .size
                    .to_logical::<f64>(monitor.scale_factor());
                (area.width, area.height)
            })
            .unwrap_or((1280.0, 800.0));
        let (width, height) = frame
            .map(|frame| mirror_inner_size(frame, work.0, work.1))
            .unwrap_or((490.0, 690.0));
        (width, height, width.min(340.0), height.min(360.0))
    } else {
        (490.0, 760.0, 340.0, 460.0)
    };
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("mirror", "1");
    query.append_pair("serial", &target.serial);
    query.append_pair("serverPort", &target.server_port.to_string());
    if let Some(id) = target.transport_id {
        query.append_pair("transport", &id.to_string());
    }
    if let Some(package) = &package {
        query.append_pair("app", package);
        query.append_pair("device", &device_name);
        query.append_pair("title", &title);
    }
    let url = WebviewUrl::App(PathBuf::from(format!("index.html?{}", query.finish())));
    let label = popup_label
        .unwrap_or_else(|| format!("mirror-{}", NEXT_WINDOW.fetch_add(1, Ordering::Relaxed)));
    let app_title = format!("{title} · {device_name}");
    WebviewWindowBuilder::new(window.app_handle(), label, url)
        .title(app_title)
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .use_https_scheme(true)
        .build()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn close_mirror(window: Window, label: String) -> Result<bool, String> {
    if window.label() != "main" || !is_screen_mirror(&label) {
        return Err("无效的镜像窗口".into());
    }
    if let Some(popup) = window.get_webview_window(&label) {
        popup.destroy().map_err(|error| error.to_string())?;
        return Ok(true);
    }
    Ok(false)
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        let app = app.clone();
        // A mirror can outlive the main window. Build any replacement off the UI thread.
        tauri::async_runtime::spawn_blocking(move || {
            let main = app.get_webview_window("main").or_else(|| {
                let config = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|w| w.label == "main")?;
                let window = WebviewWindowBuilder::from_config(&app, config)
                    .ok()?
                    .build()
                    .ok()?;
                window_size::restore(&window);
                Some(window)
            });
            if let Some(main) = main {
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
            }
        });
    }));
    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(window_size::MainWindowSize::default())
        .manage(adb_service::DeviceTrackers::default())
        .setup(|app| {
            if let Some(main) = app.get_webview_window("main") {
                window_size::restore(&main);
            }
            Ok(adb_service::setup(app)?)
        })
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) && webview.label() == "main" {
                let _ = reveal_startup_window(webview.window());
            }
        })
        .manage(bridge::Sockets::default())
        .manage(recording::Recordings::default())
        .manage(apk::ApkInstallState::default())
        .manage(updates::Updates::default())
        .on_window_event(|window, event| {
            if window.label() == "main" {
                window
                    .state::<window_size::MainWindowSize>()
                    .handle(window, event);
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if window.label() == "main" {
                    window.state::<adb_service::DeviceTrackers>().stop();
                }
                window
                    .state::<recording::Recordings>()
                    .close_window(window.label());
                window
                    .state::<bridge::Sockets>()
                    .close_window(window.label());
                if is_screen_mirror(window.label()) {
                    let _ = window
                        .app_handle()
                        .emit_to("main", "mirror-closed", window.label());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            adb::devices,
            adb::list_lan_devices,
            adb::connect_device,
            adb::disconnect_device,
            adb::device_info,
            adb::check_root,
            adb::installed_apps,
            adb::installed_app_metadata,
            adb::installed_app_icons,
            adb::app_storage,
            adb::app_has_split_apks,
            adb::scan_app_storage,
            adb::clear_app_data,
            adb::uninstall_app,
            adb::set_system_app_enabled,
            adb::launch_app,
            apk::begin_apk_drop,
            apk::append_apk_drop,
            apk::inspect_apk,
            apk::discard_apk,
            apk::install_apk,
            adb::check_commands,
            adb::android_key,
            adb::device_power,
            adb::capture_screen,
            adb::command_reference,
            files::list_files,
            files::scan_directory_storage,
            files::file_action,
            files::transfer_file,
            files::preview_file,
            files::save_device_text,
            files::begin_file_drop,
            files::append_file_drop,
            files::export_apk,
            files::save_text,
            files::save_png,
            recording::start_recording,
            recording::recording_sample,
            recording::finish_recording,
            recording::reveal_recording,
            bridge::socket_open,
            bridge::socket_read,
            bridge::socket_write,
            bridge::socket_close,
            services::list_services,
            services::manage_service,
            updates::check_update,
            updates::download_update,
            updates::open_release_page,
            updates::open_project_page,
            updates::open_downloads,
            reveal_startup_window,
            open_mirror,
            close_mirror,
        ])
        .build(tauri::generate_context!())
        .expect("failed to start AdbTool")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<window_size::MainWindowSize>().save(app);
                app.state::<recording::Recordings>().finish_all();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_size_uses_rotated_default_display_and_ignores_virtual_displays() {
        let text = "Display: mDisplayId=57\n init=1127x752 cur=1127x752\n Display: mDisplayId=0 (organized)\n init=1920x3664 cur=3664x1920 app=3664x1920\nPhysical size: 1920x3664";
        assert_eq!(current_display_size(text), FrameSize::parse("3664x1920"));
        assert_eq!(
            current_display_size("Display: mDisplayId=10\n cur=1127x752\nPhysical size: 1080x2400\nOverride size: 720x1600"),
            FrameSize::parse("720x1600"),
        );
        assert_eq!(current_display_size("Physical size: 0x1920"), None);
    }

    #[test]
    fn mirror_window_fits_landscape_and_portrait_without_stretching_video() {
        for size in ["3664x1920", "1080x2400", "2000x1200"] {
            let frame = FrameSize::parse(size).unwrap();
            let (width, height) = mirror_inner_size(frame, 1280.0, 760.0);
            assert!(width <= 1280.0 && height <= 760.0);
            assert!(
                (width / height - f64::from(frame.width) / f64::from(frame.height)).abs() < 0.01
            );
        }
    }
}
