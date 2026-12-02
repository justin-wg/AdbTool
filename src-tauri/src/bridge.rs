use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{ipc::Response, State, WebviewWindow};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        tcp::{OwnedReadHalf, OwnedWriteHalf},
        TcpStream,
    },
    sync::Mutex as AsyncMutex,
    time::timeout,
};
use tokio_util::sync::CancellationToken;

struct Socket {
    owner: String,
    reader: AsyncMutex<OwnedReadHalf>,
    writer: AsyncMutex<OwnedWriteHalf>,
    closed: CancellationToken,
}

#[derive(Default)]
pub struct Sockets {
    next: AtomicU32,
    items: Mutex<HashMap<u32, Arc<Socket>>>,
}

impl Sockets {
    fn items(&self) -> std::sync::MutexGuard<'_, HashMap<u32, Arc<Socket>>> {
        self.items
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn get(&self, id: u32, owner: &str) -> Result<Arc<Socket>, String> {
        self.items()
            .get(&id)
            .filter(|socket| socket.owner == owner)
            .cloned()
            .ok_or_else(|| "ADB 连接已关闭".into())
    }

    fn close(&self, id: u32, owner: &str) {
        let mut items = self.items();
        if items.get(&id).is_some_and(|socket| socket.owner == owner) {
            if let Some(socket) = items.remove(&id) {
                socket.closed.cancel();
            }
        }
    }

    pub fn close_window(&self, label: &str) {
        self.items().retain(|_, socket| {
            if socket.owner == label {
                socket.closed.cancel();
                false
            } else {
                true
            }
        });
    }
}

#[tauri::command]
pub async fn socket_open(
    window: WebviewWindow,
    sockets: State<'_, Sockets>,
    server_port: u16,
) -> Result<u32, String> {
    if !crate::adb_service::port_is_discovered(server_port)
        || !crate::adb_service::compatible(server_port).await
    {
        return Err("投屏所用的 ADB 服务已断开，请刷新设备列表".into());
    }
    let stream = timeout(
        Duration::from_secs(3),
        TcpStream::connect(("127.0.0.1", server_port)),
    )
    .await
    .map_err(|_| "连接本机 ADB 服务超时")?
    .map_err(|error| format!("无法访问本机 ADB 服务：{error}"))?;
    stream
        .set_nodelay(true)
        .map_err(|error| error.to_string())?;
    let (reader, writer) = stream.into_split();
    let id = sockets.next.fetch_add(1, Ordering::Relaxed);
    sockets.items().insert(
        id,
        Arc::new(Socket {
            owner: window.label().to_owned(),
            reader: AsyncMutex::new(reader),
            writer: AsyncMutex::new(writer),
            closed: CancellationToken::new(),
        }),
    );
    Ok(id)
}

#[tauri::command]
pub async fn socket_read(
    window: WebviewWindow,
    sockets: State<'_, Sockets>,
    id: u32,
) -> Result<Response, String> {
    let socket = sockets.get(id, window.label())?;
    let mut data = vec![0; 64 * 1024];
    let count = tokio::select! {
        _ = socket.closed.cancelled() => 0,
        result = async { socket.reader.lock().await.read(&mut data).await } => result.map_err(|error| error.to_string())?,
    };
    data.truncate(count);
    if count == 0 {
        sockets.close(id, window.label());
    }
    Ok(Response::new(data))
}

#[tauri::command]
pub async fn socket_write(
    window: WebviewWindow,
    sockets: State<'_, Sockets>,
    id: u32,
    data: Vec<u8>,
) -> Result<(), String> {
    if data.len() > 128 * 1024 {
        return Err("ADB 消息超出单次传输大小".into());
    }
    let socket = sockets.get(id, window.label())?;
    tokio::select! {
        _ = socket.closed.cancelled() => Err("ADB 连接已关闭".into()),
        result = async { socket.writer.lock().await.write_all(&data).await } => result.map_err(|error| error.to_string()),
    }
}

#[tauri::command]
pub fn socket_close(window: WebviewWindow, sockets: State<'_, Sockets>, id: u32) {
    sockets.close(id, window.label());
}
