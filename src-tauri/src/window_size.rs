use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{LogicalSize, Manager, WebviewWindow, Window, WindowEvent};

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Size {
    width: u32,
    height: u32,
    maximized: bool,
}

impl Size {
    fn fit(self, available: LogicalSize<u32>) -> LogicalSize<u32> {
        LogicalSize::new(
            self.width.min(available.width).max(880),
            self.height.min(available.height).max(600),
        )
    }
}

#[derive(Default)]
pub struct MainWindowSize(Mutex<Option<Size>>);

fn path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_local_data_dir().ok()?;
    Some(dir.join("window-size.json"))
}

pub fn restore(window: &WebviewWindow) {
    let saved = path(window.app_handle())
        .and_then(|file| fs::read(file).ok())
        .and_then(|bytes| serde_json::from_slice::<Size>(&bytes).ok())
        .filter(|size| size.width >= 880 && size.height >= 600);
    let Some(monitor) = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
    else {
        return;
    };
    let scale = monitor.scale_factor();
    let Ok(inner) = window.inner_size() else { return };
    let inner = inner.to_logical::<u32>(scale);
    let saved = saved.unwrap_or(Size {
        width: inner.width,
        height: inner.height,
        maximized: false,
    });
    let mut area = monitor.work_area().size.to_logical::<u32>(scale);
    // The saved size is the client area. Leave room for the native frame.
    if let Ok(outer) = window.outer_size() {
        let outer = outer.to_logical::<u32>(scale);
        area.width = area.width.saturating_sub(outer.width.saturating_sub(inner.width));
        area.height = area.height.saturating_sub(outer.height.saturating_sub(inner.height));
    }
    *window.state::<MainWindowSize>().0.lock().unwrap() = Some(saved);
    let _ = window.set_size(saved.fit(area));
    let _ = window.center();
    if saved.maximized {
        let _ = window.maximize();
    }
}

impl MainWindowSize {
    pub fn handle(&self, window: &Window, event: &WindowEvent) {
        match event {
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => {
                self.save(window.app_handle());
            }
            WindowEvent::Resized(size) if size.width > 0 && size.height > 0 => {
                if !window.is_visible().unwrap_or(false)
                    || window.is_minimized().unwrap_or(true)
                    || window.is_fullscreen().unwrap_or(true)
                {
                    return;
                }
                let Ok(scale) = window.scale_factor() else {
                    return;
                };
                let size = size.to_logical::<u32>(scale);
                self.record(size, window.is_maximized().unwrap_or(false));
            }
            _ => {}
        }
    }

    fn record(&self, size: LogicalSize<u32>, maximized: bool) {
        let mut last = self.0.lock().unwrap();
        if let Some(saved) = last.as_mut().filter(|_| maximized) {
            saved.maximized = true;
        } else {
            *last = Some(Size {
                width: size.width,
                height: size.height,
                maximized,
            });
        }
    }

    pub fn save(&self, app: &tauri::AppHandle) {
        let Some(size) = self.0.lock().unwrap().take() else {
            return;
        };
        if let (Some(file), Ok(bytes)) = (path(app), serde_json::to_vec(&size)) {
            if let Some(parent) = file.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(file, bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_logical_size_within_current_display() {
        let state = MainWindowSize::default();
        let normal = LogicalSize::new(1190, 830);
        let screen = LogicalSize::new(1440, 900);
        state.record(normal, false);
        state.record(screen, true);
        let saved = state.0.lock().unwrap().unwrap();
        assert!(saved.maximized);
        assert_eq!(saved.fit(screen), normal);
        let small = LogicalSize::new(1080, 720);
        assert_eq!(saved.fit(small), small);
        let minimum = LogicalSize::new(880, 600);
        assert_eq!(saved.fit(LogicalSize::new(800, 520)), minimum);
    }
}
