import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { AdbServerClient, type Adb } from "@yume-chan/adb";
import { AdbScrcpyClient, AdbScrcpyOptions3_3_3 } from "@yume-chan/adb-scrcpy";
import {
  AndroidKeyCode, AndroidKeyEventAction, AndroidKeyEventMeta, AndroidMotionEventAction,
  ScrcpyInstanceId, ScrcpyPointerId, type ScrcpyMediaStreamPacket, type ScrcpyControlMessageWriter,
} from "@yume-chan/scrcpy";
import { BitmapVideoFrameRenderer, WebCodecsVideoDecoder } from "@yume-chan/scrcpy-decoder-webcodecs";
import { MaybeConsumable, ReadableStream, TransformStream, WritableStream } from "@yume-chan/stream-extra";
import { ArrowDownToLine, ArrowLeft, ArrowUpRight, Bell, Camera, LayoutGrid, ClipboardPaste, House, Keyboard, Monitor, Video, PanelsTopLeft, Play, Power, RotateCw, SlidersHorizontal, Square, Volume1, Volume2 } from "lucide-react";
import { save } from "@tauri-apps/plugin-dialog";
import { defaultMirrorQuality, message, mirrorQualityKey, mirrorQualityOptions, readMirrorQuality, request, scrcpyVirtualDisplayId, type FrameSize, type MirrorQuality, type Target } from "./adb";
import { Badge, Button, Empty, Modal } from "./ui";

import { MirrorRecording, type RecordingStatus } from "./mirror-recording";
import { MirrorToolbar, type MirrorAction } from "./mirror-toolbar";

const version = "3.3.3";
const sink = () => new WritableStream<string>({ write() {} });

function connector(signal: AbortSignal, serverPort: number): AdbServerClient.ServerConnector {
  return {
    async connect(options) {
      signal.throwIfAborted();
      options?.signal?.throwIfAborted();
      const id = await request<number>("socket_open", { serverPort });
      let done = false;
      let resolveClosed: (value: undefined) => void = () => {};
      const closed = new Promise<undefined>((resolve) => { resolveClosed = resolve; });
      async function close() {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", abort);
        options?.signal?.removeEventListener("abort", abort);
        resolveClosed(undefined);
        await request("socket_close", { id }).catch(() => undefined);
      }
      const abort = () => { void close(); };
      signal.addEventListener("abort", abort, { once: true });
      options?.signal?.addEventListener("abort", abort);
      if (signal.aborted || options?.signal?.aborted) { await close(); throw new Error("连接已取消"); }
      return {
        closed,
        close,
        readable: new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (done) { controller.close(); return; }
            try {
              const bytes = new Uint8Array(await request<ArrayBuffer>("socket_read", { id }));
              if (bytes.byteLength > 0) controller.enqueue(bytes);
              else { controller.close(); await close(); }
            } catch (error) {
              if (done) controller.close();
              else { controller.error(error); await close(); }
            }
          },
          cancel: close,
        }),
        writable: new MaybeConsumable.WritableStream<Uint8Array>({
          async write(bytes) {
            for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
              await request("socket_write", { id, data: Array.from(bytes.subarray(offset, offset + 64 * 1024)) });
            }
          },
          close,
          abort: close,
        }),
      };
    },
    addReverseTunnel() { throw new Error("投屏使用 ADB forward"); },
    removeReverseTunnel() {},
    clearReverseTunnels() {},
  };
}

async function pushDeviceCode(adb: Adb, name: string, remotePath: string, signal: AbortSignal) {
  const response = await fetch(new URL(`/vendor/${name}`, location.href), { signal });
  if (!response.ok) throw new Error(`无法加载 ${name} (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  await AdbScrcpyClient.pushServer(adb, new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } }), remotePath);
}

type MirrorSession = { recording: MirrorRecording; control: ScrcpyControlMessageWriter; decoder: WebCodecsVideoDecoder; back?: () => Promise<void> };

const deviceKeys = [
  ["返回", ArrowLeft, AndroidKeyCode.AndroidBack], ["主页", House, 3], ["最近任务", PanelsTopLeft, 187],
  ["电源", Power, 26], ["音量加", Volume2, 24], ["音量减", Volume1, 25],
] as const;

export function Mirror({ target, packageName, standalone = false, openWindow, popup, renderLauncher, notify }: {
  target: Target; packageName?: string; standalone?: boolean; notify: (text: string, recordingPath?: string) => void;
  renderLauncher?: (close: () => void, started: () => void) => React.ReactNode;
  openWindow?: (frameSize: FrameSize | undefined, pause: () => Promise<void>) => void;
  popup?: { opening: boolean; restore: () => void };
}) {
  const poppedOut = popup?.opening === false;
  const suspended = !!popup;
  const overlay = standalone && !packageName;
  const [edge, setEdge] = useState<"top" | "bottom">();
  const [playing, setPlaying] = useState(standalone || poppedOut);
  const [generation, setGeneration] = useState(0);
  const [status, setStatus] = useState<"idle" | "starting" | "live" | "error">(standalone ? "starting" : "idle");
  const [error, setError] = useState("");
  const [recordStatus, setRecordStatus] = useState<RecordingStatus>("idle");
  const choosingRecording = useRef(false);
  const [more, setMore] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [textOpen, setTextOpen] = useState(false);
  const [text, setText] = useState("");
  const [stats, setStats] = useState({ width: 0, height: 0, fps: 0 });
  const [quality, setQuality] = useState(() => {
    try { return readMirrorQuality(localStorage.getItem(mirrorQualityKey)); } catch { return defaultMirrorQuality; }
  });
  const [draftQuality, setDraftQuality] = useState<MirrorQuality>();
  const host = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const active = useRef<MirrorSession | null>(null);
  const teardown = useRef<Promise<void>>(Promise.resolve());
  const cancelPlayback = useRef<(() => void) | null>(null);
  const fingers = useRef(new Set<number>());
  const pressed = useRef(new Set<AndroidKeyCode>());
  const lastMove = useRef(0);

  useEffect(() => {
    if (poppedOut) {
      setPlaying(true);
      setMore(false);
    }
  }, [poppedOut]);

  useEffect(() => {
    if (!playing || suspended) return;
    setRecordStatus("idle");
    const recording = new MirrorRecording(value => { if (active.current?.recording === recording) setRecordStatus(value); }, notify);
    const previousTeardown = teardown.current;
    const sockets = new AbortController();
    const abortPlayback = new AbortController();
    const parent = host.current;
    let playback: Awaited<ReturnType<typeof AdbScrcpyClient.start>> | undefined;
    let decoder: WebCodecsVideoDecoder | undefined;
    let adb: Adb | undefined;
    const remoteFiles: string[] = [];
    let measuring: ReturnType<typeof setInterval> | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    let lastServerLine = "";
    let cleaned = false;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      abortPlayback.abort();
      clearInterval(measuring); clearTimeout(startupTimer);
      const saved = recording.stop();
      setRecordStatus("idle");
      active.current = null; fingers.current.clear(); pressed.current.clear();
      decoder?.dispose();
      if (parent) parent.querySelector("canvas")?.remove();
      const graceful = async () => {
        try { await playback?.close(); }
        finally {
          if (remoteFiles.length) await adb?.rm(remoteFiles, { force: true }).catch(() => undefined);
          await adb?.close().catch(() => undefined);
        }
      };
      const disconnected = new Promise<void>((resolve) => {
        const finish = () => { sockets.abort(); resolve(); };
        const fallback = setTimeout(finish, 2000);
        void graceful().catch(() => undefined).finally(() => { clearTimeout(fallback); finish(); });
      });
      teardown.current = Promise.all([saved, disconnected]).then(() => undefined);
    };

    const fail = (reason: unknown) => {
      if (cancelled) return;
      const detail = message(reason);
      setError(lastServerLine && !detail.includes(lastServerLine) ? `${detail}\n${lastServerLine}` : detail);
      setStatus("error"); setPlaying(false);
    };

    setStatus("starting"); setError(""); setStats({ width: 0, height: 0, fps: 0 });
    startupTimer = setTimeout(() => fail(packageName
      ? "独立窗口没有收到画面。设备或应用可能不支持虚拟显示，请尝试在主屏幕打开。"
      : "等待设备画面超时。请检查屏幕是否亮起以及设备是否仍在线。"), 22000);

    const start = async () => {
      await previousTeardown;
      if (cancelled) return;
      if (!WebCodecsVideoDecoder.isSupported) throw new Error("当前系统 WebView 未提供 WebCodecs 视频解码，请更新系统或 WebView2。");
      const support = await VideoDecoder.isConfigSupported({ codec: "avc1.420028" });
      if (!support.supported) throw new Error("当前系统 WebView 不支持 H.264 解码。");
      if (cancelled) return;
      const client = new AdbServerClient(connector(sockets.signal, target.server_port));
      const device = await client.createAdb(target.transport_id == null ? { serial: target.serial } : { transportId: BigInt(target.transport_id) });
      adb = device;
      if (cancelled) { await device.close().catch(() => undefined); return; }
      const remotePath = `/data/local/tmp/adbtool-${globalThis.crypto.randomUUID()}.jar`;
      remoteFiles.push(remotePath);
      await pushDeviceCode(device, `scrcpy-server-v${version}`, remotePath, abortPlayback.signal);
      if (cancelled) { await adb.rm(remotePath, { force: true }).catch(() => undefined); return; }
      const usePicoBack = packageName && await device.getProp("ro.build.version.sdk") === "29"
        && (await device.getProp("ro.product.manufacturer")).toLowerCase() === "pico";
      if (cancelled) return;
      const options = new AdbScrcpyOptions3_3_3({
        video: true, audio: false, control: true, tunnelForward: true, videoCodec: "h264",
        ...quality, scid: ScrcpyInstanceId.random(),
        ...(packageName ? { newDisplay: "900x1600/320", vdSystemDecorations: false } : {}),
      }, { version });
      playback = await AdbScrcpyClient.start(device, remotePath, options);
      if (cancelled) { await playback.close().catch(() => undefined); return; }
      let displayId: string | undefined;
      void playback.output.pipeTo(new WritableStream<string>({ write(line) {
        lastServerLine = line.trim() || lastServerLine;
        if (usePicoBack) displayId = scrcpyVirtualDisplayId(line) ?? displayId;
      } })).catch(() => undefined);
      void playback.exited.then(() => fail("投屏服务已退出"), fail);
      const control = playback.controller;
      if (!control) throw new Error("设备没有提供控制通道");
      if (packageName) await control.startApp(packageName);
      const stream = await playback.videoStream;
      if (cancelled) return;
      const canvas = document.createElement("canvas");
      canvas.setAttribute("aria-label", "安卓实时画面");
      parent?.prepend(canvas);
      decoder = new WebCodecsVideoDecoder({ codec: stream.metadata.codec, renderer: new BitmapVideoFrameRenderer(canvas) });
      const backPath = `${remotePath}.back.jar`;
      let backBusy = false;
      let backReady = false;
      const back = usePicoBack ? async () => {
        if (cancelled || backBusy) return;
        if (!displayId) throw new Error("未识别到当前独立窗口的屏幕编号");
        const shell = device.subprocess.shellProtocol;
        if (!shell) throw new Error("设备没有提供独立窗口返回所需的 ADB Shell");
        backBusy = true;
        try {
          if (!backReady) {
            if (!remoteFiles.includes(backPath)) remoteFiles.push(backPath);
            await pushDeviceCode(device, "pico-virtual-display-back.jar", backPath, abortPlayback.signal);
            if (cancelled) { await device.rm(backPath, { force: true }).catch(() => undefined); return; }
            backReady = true;
          }
          const outcome = await shell.spawnWaitText([`CLASSPATH=${backPath}`, "app_process", "/", "PicoVirtualDisplayBack", displayId]);
          if (outcome.exitCode !== 0) throw new Error(outcome.stderr.trim() || "独立窗口返回失败");
        } finally { backBusy = false; }
      } : undefined;
      active.current = { control, decoder, back, recording };

      let previous = 0;
      measuring = setInterval(() => {
        if (!decoder || cancelled) return;
        const rendered = decoder.framesRendered;
        if (rendered > 0) {
          clearTimeout(startupTimer);
          setStatus("live");
          setStats({ width: decoder.width, height: decoder.height, fps: Math.max(0, rendered - previous) });
        }
        previous = rendered;
      }, 1000);
      void playback.clipboard?.pipeTo(sink(), { signal: abortPlayback.signal }).catch(() => undefined);
      const recorded = stream.stream.pipeThrough(new TransformStream<ScrcpyMediaStreamPacket, ScrcpyMediaStreamPacket>({
        async transform(packet, controller) { await recording.packet(packet); controller.enqueue(packet); },
      }));
      void recorded.pipeTo(decoder.writable, { signal: abortPlayback.signal }).then(() => fail("设备视频流已关闭"), fail);
    };

    void start().catch(fail);
    const cancel = () => { cancelled = true; cleanup(); };
    cancelPlayback.current = cancel;
    return () => { cancel(); cancelPlayback.current = null; };
  }, [playing, suspended, generation, target.serial, target.transport_id, target.server_port, packageName, quality]);

  function applyQuality(event: React.FormEvent) {
    event.preventDefault();
    if (!draftQuality) return;
    if (draftQuality.maxSize !== quality.maxSize || draftQuality.videoBitRate !== quality.videoBitRate || draftQuality.maxFps !== quality.maxFps) {
      setQuality(draftQuality);
      try { localStorage.setItem(mirrorQualityKey, JSON.stringify(draftQuality)); } catch { /* Storage may be disabled. */ }
    }
    setDraftQuality(undefined);
  }

  const control = () => active.current?.control;
  const perform = (operation: (controller: ScrcpyControlMessageWriter) => Promise<void>) => {
    const writer = control();
    if (writer) void operation(writer).catch((reason) => notify(message(reason)));
  };
  const go = () => { setError(""); setMore(false); setPlaying(true); setGeneration((i) => i + 1); };
  const stop = () => { setStatus("idle"); setPlaying(false); setMore(false); };

  function revealControls(event: PointerEvent<HTMLElement>) {
    if (event.pointerType !== "mouse" || event.buttons) return;
    const { top, bottom } = event.currentTarget.getBoundingClientRect();
    const videoBottom = host.current?.parentElement?.getBoundingClientRect().bottom ?? bottom;
    const toolbar = event.target instanceof Element ? event.target.closest(".mirror-header, .mirror-tools") : null;
    let next: typeof edge;
    if (toolbar) next = toolbar.classList.contains("mirror-header") ? "top" : "bottom";
    else if (event.clientY - top <= 36) next = "top";
    else if (videoBottom - event.clientY <= 36) next = "bottom";
    if (edge !== next) setEdge(next);
    if (more && next !== "bottom") setMore(false);
  }

  const tapKey = (number: number) => {
    const back = active.current?.back;
    if (number === AndroidKeyCode.AndroidBack && back) {
      void back().catch((reason) => notify(message(reason)));
      return;
    }
    const writer = control();
    if (!writer) {
      if (!packageName) void request("android_key", { target, key: number }).catch((reason) => notify(message(reason)));
      return;
    }
    perform(async (control) => {
      await control.injectKeyCode({ action: AndroidKeyEventAction.Down, keyCode: number as AndroidKeyCode, repeat: 0, metaState: 0 });
      await control.injectKeyCode({ action: AndroidKeyEventAction.Up, keyCode: number as AndroidKeyCode, repeat: 0, metaState: 0 });
    });
  };

  function position(clientX: number, clientY: number, allowOutside = false) {
    const canvas = host.current?.querySelector("canvas");
    if (!canvas?.width || !canvas.height) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    const x = (clientX - rect.left - (rect.width - canvas.width * scale) / 2) / scale;
    const y = (clientY - rect.top - (rect.height - canvas.height * scale) / 2) / scale;
    if (!allowOutside && (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height)) return;
    const clamp = (v: number, limit: number) => Math.round(Math.min(Math.max(v, 0), limit - 1));
    return {
      pointerX: clamp(x, canvas.width),
      pointerY: clamp(y, canvas.height),
      videoWidth: canvas.width, videoHeight: canvas.height,
    };
  }

  function pointer(event: PointerEvent<HTMLDivElement>, action: AndroidMotionEventAction) {
    if (!control() || event.button === 2 || (action === AndroidMotionEventAction.Down && event.target !== host.current?.querySelector("canvas"))) return;
    const coords = position(event.clientX, event.clientY, action !== AndroidMotionEventAction.Down);
    if (!coords) return;
    if (action === AndroidMotionEventAction.Down) {
      event.preventDefault();
      keyboard.current?.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      fingers.current.add(event.pointerId);
    } else if (!fingers.current.has(event.pointerId)) return;
    if (action === AndroidMotionEventAction.Move) {
      if (performance.now() - lastMove.current < 16) return;
      lastMove.current = performance.now();
    } else if (action === AndroidMotionEventAction.Up || action === AndroidMotionEventAction.Cancel) {
      fingers.current.delete(event.pointerId);
    }
    perform((writer) => writer.injectTouch({
      action, pointerId: event.pointerType === "mouse" ? ScrcpyPointerId.Finger : BigInt(event.pointerId),
      ...coords, pressure: action === AndroidMotionEventAction.Up || action === AndroidMotionEventAction.Cancel ? 0 : 1,
      actionButton: 0, buttons: 0,
    }));
  }

  function key(event: KeyboardEvent<HTMLDivElement>, action: AndroidKeyEventAction) {
    if (!control() || event.target !== keyboard.current || event.nativeEvent.isComposing
      || event.key === "Process" || event.key === "Dead" || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      keyboard.current?.blur();
      return;
    }
    if (event.code === "Tab" && (event.ctrlKey || event.altKey || event.metaKey)) return;
    if ((event.metaKey || event.ctrlKey) && event.code === "KeyV") return;
    const code = AndroidKeyCode[event.code as keyof typeof AndroidKeyCode];
    if (code == null) return;
    event.preventDefault();
    if (action === AndroidKeyEventAction.Down) pressed.current.add(code);
    else pressed.current.delete(code);
    const metaState = (event.altKey ? 2 : 0) | (event.shiftKey ? 1 : 0) | (event.ctrlKey || event.metaKey ? 4096 : 0);
    perform((writer) => writer.injectKeyCode({ action, keyCode: code, repeat: event.repeat ? 1 : 0, metaState: metaState as AndroidKeyEventMeta }));
  }

  function release() {
    const keys = [...pressed.current];
    pressed.current.clear();
    for (const keyCode of keys) perform((writer) => writer.injectKeyCode({ action: AndroidKeyEventAction.Up, keyCode, repeat: 0, metaState: 0 }));
  }

  const paste = (content: string) => {
    if (!content) return;
    const len = new TextEncoder().encode(content).byteLength;
    if (len > 256 * 1024) { notify("文本超过 256 KB，请分段发送"); return; }
    perform((writer) => writer.setClipboard({ sequence: 0n, paste: true, content }));
  };
  const screenshot = async () => {
    try {
      const path = await save({ defaultPath: `android-${Date.now()}.png`, filters: [{ name: "PNG", extensions: ["png"] }] });
      if (!path) return;
      if (packageName && active.current) {
        const blob = await active.current.decoder.snapshot();
        if (!blob) throw new Error("当前画面无法截图");
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const data = Array.from(bytes);
        await request("save_png", { path, data });
      } else {
        await request("capture_screen", { target, path });
      }
      notify("截图已保存");
    } catch (reason) { notify(message(reason)); }
  };

  async function toggleRecording() {
    const session = active.current;
    if (!session || choosingRecording.current) return;
    if (recordStatus !== "idle") { await session.recording.stop(); return; }
    choosingRecording.current = true;
    try {
      const path = await save({ defaultPath: `android-${Date.now()}.mp4`, filters: [{ name: "MP4 视频", extensions: ["mp4"] }] });
      if (!path || session !== active.current) return;
      if (await session.recording.start(path)) await session.control.resetVideo();
    } catch (reason) { notify(message(reason)); await session.recording.stop(); }
    finally { choosingRecording.current = false; }
  }

  const live = status === "live";
  const needsSession = Boolean(packageName && !live);
  const actions: MirrorAction[] = deviceKeys.map(([label, icon, code]) => ({ label, icon, disabled: needsSession, run: () => tapKey(code) }));
  actions.splice(3, 0, { label: recordStatus === "idle" ? "开始录屏" : "停止录屏", icon: Video,
    disabled: !live || recordStatus === "saving", run: () => void toggleRecording() });
  if (renderLauncher) actions.splice(0, 0, { label: "打开应用", icon: LayoutGrid, run: () => setLauncherOpen(true) });
  actions.push(
    { label: "保存截图", icon: Camera, disabled: needsSession, run: () => void screenshot() },
    { label: "通知栏", icon: Bell, disabled: !live, run: () => perform(writer => writer.expandNotificationPanel()) },
    { label: "旋转屏幕", icon: RotateCw, disabled: !live, run: () => perform(writer => writer.rotateDevice()) },
    { label: "发送文本", icon: Keyboard, disabled: !live, run: () => { setText(""); setTextOpen(true); } },
    { label: "粘贴到安卓", icon: ClipboardPaste, disabled: !live, run: () => void navigator.clipboard.readText().then(paste).catch(() => { setText(""); setTextOpen(true); }) },
  );
  if (!packageName) actions.push(
    { label: "唤醒设备", icon: Power, run: () => tapKey(224) },
    { label: "熄灭屏幕", icon: ArrowDownToLine, run: () => tapKey(223) },
  );

  if (popup) {
    return <section className="mirror-stage" aria-label="安卓实时控制">
      <div className="mirror-placeholder">
        <Empty icon={Monitor} title={popup.opening ? "正在弹出窗口…" : "已弹出窗口"}>
          {!popup.opening && <Button icon={ArrowLeft} variant="primary" onClick={popup.restore}>恢复</Button>}
        </Empty>
      </div>
    </section>;
  }

  const frameStatus = stats.width ? `${stats.width} × ${stats.height} · ${stats.fps} FPS` : "H.264";
  return <section className={overlay ? "mirror-stage mirror-overlay" : standalone ? "mirror-stage" : "mirror-stage mirror-rail"}
    aria-label={packageName ? "应用独立显示" : "安卓实时控制"}
    data-edge={edge}
    onPointerMove={standalone ? revealControls : undefined}
    onPointerLeave={standalone ? () => { setEdge(undefined); setMore(false); } : undefined}>
    <header className="mirror-header">
      <Badge tone={status === "live" ? "online" : "neutral"} dot>{status === "live" ? "实时镜像" : status === "starting" ? "正在连接" : "投屏"}</Badge>
      {recordStatus !== "idle" && <span role="status" className="record-state">{recordStatus === "recording" ? "录屏中" : recordStatus === "waiting" ? "等待关键帧" : "正在保存"}</span>}
      {overlay ? <code>{frameStatus}</code> : <strong>{packageName ? "独立显示" : "主屏幕"}</strong>}
      <div className="actions">
        <Button icon={SlidersHorizontal} onClick={() => setDraftQuality(quality)}>画质</Button>
        {openWindow && <Button icon={ArrowUpRight} onClick={() => {
          const decoder = active.current?.decoder;
          const frame = decoder?.width && decoder.height ? { width: decoder.width, height: decoder.height } : undefined;
          openWindow(frame, () => { cancelPlayback.current?.(); return teardown.current; });
        }}>弹出镜像</Button>}
        {playing && <Button icon={Square} onClick={stop}>停止</Button>}
      </div>
    </header>
    <div className="mirror-center">
      <div className={`video-shell ${status === "live" ? "running" : ""}`}>
        <div className="video-view" ref={host} aria-label="安卓画面键鼠输入区"
          onPointerDown={(event) => pointer(event, AndroidMotionEventAction.Down)}
          onPointerMove={(event) => pointer(event, AndroidMotionEventAction.Move)}
          onPointerUp={(event) => pointer(event, AndroidMotionEventAction.Up)}
          onPointerCancel={(event) => pointer(event, AndroidMotionEventAction.Cancel)}
          onContextMenu={(event) => { if (control()) { event.preventDefault(); tapKey(AndroidKeyCode.AndroidBack); } }}
          onWheel={(event) => {
            const coords = position(event.clientX, event.clientY);
            if (coords) perform((writer) => writer.injectScroll({
              ...coords, scrollX: Math.max(-16, Math.min(16, -event.deltaX / 100)),
              scrollY: Math.max(-16, Math.min(16, -event.deltaY / 100)), buttons: 0,
            }));
          }}
          onKeyDown={(event) => key(event, AndroidKeyEventAction.Down)}
          onKeyUp={(event) => key(event, AndroidKeyEventAction.Up)}
          onBlur={release}
          onPaste={(event) => { if (control()) { event.preventDefault(); paste(event.clipboardData.getData("text")); } }}>
          <textarea ref={keyboard} className="keyboard-capture" aria-label="安卓键盘输入，按 Esc 退出焦点"
            spellCheck={false} autoComplete="off"
            onCompositionEnd={(event) => { paste(event.data); event.currentTarget.value = ""; }}
            onInput={(event) => { if (!(event.nativeEvent as InputEvent).isComposing) event.currentTarget.value = ""; }} />
        </div>
        {status !== "live" && <div className="mirror-placeholder">
          <Empty icon={Monitor} title={status === "starting" ? "正在启动投屏" : status === "error" ? "投屏连接失败" : "连接设备画面"}>
            {status === "starting" && <p>正在等待第一帧画面。</p>}
            {error && <p className="mirror-error">{error}</p>}
            {status !== "starting" && <Button icon={Play} variant="primary" onClick={go}>{status === "error" ? "重新连接" : "开始投屏"}</Button>}
          </Empty>
        </div>}
      </div>
      <MirrorToolbar vertical={!standalone} actions={actions} more={more} setMore={setMore} />
    </div>
    {launcherOpen && renderLauncher?.(() => setLauncherOpen(false), () => { if (!playing) go(); })}
    {!overlay && <footer className="mirror-status"><span><Keyboard size={15} />鼠标与键盘控制</span><code>{frameStatus}</code></footer>}
    {draftQuality && <Modal title="投屏画质" description={playing ? "应用后会自动重新连接投屏。" : "设置用于下一次投屏。"} close={() => setDraftQuality(undefined)}>
      <form className="dialog-body quality-form" onSubmit={applyQuality}>
        <div className="actions" aria-label="画质预设">
          <Button onClick={() => setDraftQuality({ maxSize: 720, videoBitRate: 1_000_000, maxFps: 24 })}>弱网</Button>
          <Button onClick={() => setDraftQuality({ maxSize: 1280, videoBitRate: 3_000_000, maxFps: 30 })}>均衡</Button>
          <Button onClick={() => setDraftQuality(defaultMirrorQuality)}>清晰</Button>
        </div>
        <label>分辨率上限（最长边）<select value={draftQuality.maxSize} onChange={(event) => setDraftQuality({ ...draftQuality, maxSize: Number(event.target.value) })}>
          {mirrorQualityOptions.maxSize.map((value) => <option key={value} value={value}>{value ? `${value} px` : "原始分辨率"}</option>)}
        </select></label>
        <label>视频码率<select value={draftQuality.videoBitRate} onChange={(event) => setDraftQuality({ ...draftQuality, videoBitRate: Number(event.target.value) })}>
          {mirrorQualityOptions.videoBitRate.map((value) => <option key={value} value={value}>{value / 1_000_000} Mbps</option>)}
        </select></label>
        <label>帧率上限<select value={draftQuality.maxFps} onChange={(event) => setDraftQuality({ ...draftQuality, maxFps: Number(event.target.value) })}>
          {mirrorQualityOptions.maxFps.map((value) => <option key={value} value={value}>{value} FPS</option>)}
        </select></label>
        <footer className="dialog-actions"><Button onClick={() => setDraftQuality(undefined)}>取消</Button><Button type="submit" variant="primary">应用画质</Button></footer>
      </form>
    </Modal>}
    {textOpen && <Modal title="发送到安卓输入框" description="请先在安卓画面里选中输入框。支持中文和多行文本。" close={() => setTextOpen(false)}>
      <form className="dialog-body" onSubmit={(event) => { event.preventDefault(); paste(text); setTextOpen(false); keyboard.current?.focus({ preventScroll: true }); }}>
        <label>文本<textarea autoFocus rows={4} value={text} onChange={(event) => setText(event.target.value)} required /></label>
        <footer className="dialog-actions"><Button type="submit" variant="primary">发送文字</Button></footer>
      </form>
    </Modal>}
  </section>;
}
