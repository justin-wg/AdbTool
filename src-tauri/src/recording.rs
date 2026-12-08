//! Mux the mirror's H.264 samples directly into a local MP4.
use mp4::{AvcConfig, Mp4Config, Mp4Sample, Mp4Writer};
use std::{collections::HashMap, fs::File, path::PathBuf, sync::Mutex, time::Instant};
use tauri::{
    ipc::{InvokeBody, Request},
    State, Window,
};
use tempfile::NamedTempFile;

struct Recording {
    id: String,
    path: PathBuf,
    temp: NamedTempFile,
    writer: Mp4Writer<File>,
    first_ms: Option<u64>,
    pending: Option<Mp4Sample>,
    last_arrival: Instant,
}

impl Recording {
    fn new(id: String, path: PathBuf, config: AvcConfig) -> Result<Self, String> {
        if !path.is_absolute()
            || !path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
        {
            return Err("请选择电脑上的 MP4 文件".into());
        }
        if config.width == 0
            || config.height == 0
            || config.seq_param_set.len() < 4
            || config.pic_param_set.is_empty()
            || config.seq_param_set.len() > 65535
            || config.pic_param_set.len() > 65535
        {
            return Err("无效的 H.264 视频配置".into());
        }
        let temp = NamedTempFile::new_in(path.parent().ok_or("无效的保存位置")?)
            .map_err(|e| e.to_string())?;
        let file = temp.reopen().map_err(|e| e.to_string())?;
        let mut writer = Mp4Writer::write_start(
            file,
            &Mp4Config {
                major_brand: "isom".parse().unwrap(),
                minor_version: 512,
                compatible_brands: vec!["isom".parse().unwrap(), "avc1".parse().unwrap()],
                timescale: 1000,
            },
        )
        .map_err(|e| e.to_string())?;
        writer
            .add_track(&config.into())
            .map_err(|e| e.to_string())?;
        Ok(Self {
            id,
            path,
            temp,
            writer,
            first_ms: None,
            pending: None,
            last_arrival: Instant::now(),
        })
    }

    fn sample(&mut self, ms: u64, key: bool, data: &[u8]) -> Result<(), String> {
        if self.first_ms.is_none() && !key {
            return Ok(());
        }
        let mut start = ms.saturating_sub(*self.first_ms.get_or_insert(ms));
        if let Some(mut previous) = self.pending.take() {
            start = start.max(previous.start_time + 1);
            previous.duration = (start - previous.start_time).min(u32::MAX as u64) as u32;
            self.writer
                .write_sample(1, &previous)
                .map_err(|e| e.to_string())?;
        }
        self.pending = Some(Mp4Sample {
            start_time: start,
            duration: 1,
            rendering_offset: 0,
            is_sync: key,
            bytes: data.to_vec().into(),
        });
        self.last_arrival = Instant::now();
        Ok(())
    }

    fn finish(mut self) -> Result<(), String> {
        let mut last = self
            .pending
            .take()
            .ok_or("未收到可录制的关键帧，未生成文件")?;
        last.duration = self
            .last_arrival
            .elapsed()
            .as_millis()
            .clamp(1, u32::MAX as u128) as u32;
        self.writer
            .write_sample(1, &last)
            .and_then(|_| self.writer.write_end())
            .map_err(|e| e.to_string())?;
        self.writer
            .into_writer()
            .sync_all()
            .map_err(|e| e.to_string())?;
        self.temp
            .persist(self.path)
            .map_err(|e| e.error.to_string())?;
        Ok(())
    }
}

#[derive(Default)]
pub struct Recordings(Mutex<HashMap<String, Recording>>);

impl Recordings {
    fn items(&self) -> std::sync::MutexGuard<'_, HashMap<String, Recording>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    pub fn finish_all(&self) {
        for (_, clip) in self.items().drain() {
            if let Err(e) = clip.finish() {
                eprintln!("录屏结束：{e}");
            }
        }
    }
    pub fn close_window(&self, owner: &str) {
        let clip = self.items().remove(owner);
        if let Some(clip) = clip {
            if let Err(e) = clip.finish() {
                eprintln!("录屏结束：{e}");
            }
        }
    }
}

#[tauri::command]
pub async fn start_recording(
    window: Window,
    state: State<'_, Recordings>,
    id: String,
    path: PathBuf,
    width: u16,
    height: u16,
    sps: Vec<u8>,
    pps: Vec<u8>,
) -> Result<(), String> {
    let mut items = state.items();
    if items.contains_key(window.label()) || items.values().any(|r| r.path == path) {
        return Err("此窗口或文件正在录屏".into());
    }
    let clip = Recording::new(
        id,
        path,
        AvcConfig {
            width,
            height,
            seq_param_set: sps,
            pic_param_set: pps,
        },
    )?;
    items.insert(window.label().to_owned(), clip);
    Ok(())
}

#[tauri::command]
pub async fn recording_sample(
    window: Window,
    state: State<'_, Recordings>,
    request: Request<'_>,
) -> Result<(), String> {
    let header = |k| {
        request
            .headers()
            .get::<&str>(k)
            .and_then(|v| v.to_str().ok())
    };
    let id = header("x-clip").ok_or("缺少录屏编号")?;
    let ms = header("x-time")
        .and_then(|v| v.parse().ok())
        .ok_or("缺少录屏时间")?;
    let InvokeBody::Raw(data) = request.body() else {
        return Err("无效录屏数据".into());
    };
    let mut items = state.items();
    let clip = items
        .get_mut(window.label())
        .filter(|r| r.id == id)
        .ok_or("录屏已经结束")?;
    let result = clip.sample(ms, header("x-key") == Some("1"), data);
    if result.is_err() {
        items.remove(window.label());
    }
    result
}

#[tauri::command]
pub async fn reveal_recording(path: PathBuf) -> Result<(), String> {
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
        || !path.is_file()
    {
        return Err("找不到录屏文件，请检查文件是否已移动或删除".into());
    }
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(&path)
            .status()
            .await
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err("无法在访达中显示录屏文件".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut selection = std::ffi::OsString::from("/select,\"");
        selection.push(&path);
        selection.push("\"");
        std::process::Command::new("explorer.exe")
            .raw_arg(selection)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    open::that_detached(path.parent().ok_or("无效的文件位置")?).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn finish_recording(
    window: Window,
    state: State<'_, Recordings>,
    id: String,
) -> Result<(), String> {
    let mut items = state.items();
    if !items.get(window.label()).is_some_and(|r| r.id == id) {
        return Err("录屏已经结束".into());
    }
    let clip = items.remove(window.label()).unwrap();
    clip.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn clip(path: PathBuf) -> Recording {
        Recording::new(
            "test".into(),
            path,
            AvcConfig {
                width: 160,
                height: 96,
                seq_param_set: vec![0x67, 0x42, 0, 0x1e],
                pic_param_set: vec![0x68, 0xce],
            },
        )
        .unwrap()
    }
    #[test]
    fn recording_waits_for_sync_and_keeps_the_original_on_empty_stop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.mp4");
        std::fs::write(&path, b"original").unwrap();
        let mut empty = clip(path.clone());
        empty.sample(100, false, b"delta").unwrap();
        assert!(empty.finish().is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        let mut recording = clip(path.clone());
        recording.sample(100, false, b"ignored").unwrap();
        recording.sample(200, true, b"key").unwrap();
        recording.sample(340, false, b"next").unwrap();
        recording.finish().unwrap();
        let file = File::open(path).unwrap();
        let size = file.metadata().unwrap().len();
        let mut file = mp4::Mp4Reader::read_header(file, size).unwrap();
        assert_eq!(file.sample_count(1).unwrap(), 2);
        let first = file.read_sample(1, 1).unwrap().unwrap();
        assert!(first.is_sync);
        assert_eq!(first.duration, 140);
        assert_eq!(&first.bytes[..], b"key");
    }
}
