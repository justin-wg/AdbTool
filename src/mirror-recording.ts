import { invoke } from "@tauri-apps/api/core";
import { annexBSplitNalu, h264ParseConfiguration, type ScrcpyMediaStreamPacket } from "@yume-chan/scrcpy";
import { message } from "./adb";

export type RecordingStatus = "idle" | "waiting" | "recording" | "saving";

// One recorder belongs to one scrcpy stream, including a virtual display.
export class MirrorRecording {
  private config?: Uint8Array;
  private clip?: { id: string; path: string; started: boolean };
  private writing: Promise<unknown> = Promise.resolve();
  private finishing?: Promise<void>;

  constructor(private status: (value: RecordingStatus) => void, private notify: (text: string, recordingPath?: string) => void) {}

  async start(path: string) {
    if (this.clip || this.finishing) return false;
    if (!this.config) throw new Error("尚未收到投屏视频配置，请稍后再试");
    const config = h264ParseConfiguration(this.config);
    const clip = { id: crypto.randomUUID(), path, started: false };
    this.clip = clip;
    this.status("waiting");
    this.writing = invoke("start_recording", { id: clip.id, path, width: config.croppedWidth, height: config.croppedHeight,
      sps: Array.from(config.sequenceParameterSet), pps: Array.from(config.pictureParameterSet) });
    try { await this.writing; }
    catch (error) {
      if (this.clip === clip) { this.clip = undefined; this.status("idle"); throw error; }
    }
    return this.clip === clip;
  }

  async packet(packet: ScrcpyMediaStreamPacket) {
    if (packet.type === "configuration") {
      const old = this.config;
      this.config = packet.data.slice();
      if (this.clip && old && (old.length !== packet.data.length || old.some((b, i) => b !== packet.data[i]))) {
        await this.stop("投屏分辨率或编码配置已改变");
      }
      return;
    }
    const clip = this.clip;
    if (!clip || (!clip.started && !packet.keyframe)) return;
    try {
      await this.writing;
      if (clip !== this.clip) return;
      const units = Array.from(annexBSplitNalu(packet.data));
      const sample = new Uint8Array(units.reduce((n, unit) => n + 4 + unit.length, 0));
      const view = new DataView(sample.buffer);
      let offset = 0;
      for (const unit of units) {
        view.setUint32(offset, unit.length);
        sample.set(unit, offset + 4);
        offset += unit.length + 4;
      }
      if (packet.pts === undefined) throw new Error("视频帧缺少时间戳");
      this.writing = invoke("recording_sample", sample, { headers: {
        "x-clip": clip.id, "x-time": String(packet.pts / 1000n), "x-key": packet.keyframe ? "1" : "0",
      } });
      await this.writing;
      if (this.clip === clip && !clip.started) { clip.started = true; this.status("recording"); }
    } catch (error) {
      if (this.clip === clip) {
        this.notify(`写入录屏失败：${message(error)}`);
        await this.stop();
      }
    }
  }

  stop(reason?: string): Promise<void> {
    if (this.finishing) return this.finishing;
    const clip = this.clip;
    if (!clip) return Promise.resolve();
    this.clip = undefined;
    this.status("saving");
    this.finishing = (async () => {
      try {
        await this.writing;
        await invoke("finish_recording", { id: clip.id });
        this.notify(`${reason ? reason + "，" : ""}录屏已保存到 ${clip.path}`, clip.path);
      } catch (error) { this.notify(message(error)); }
      finally { this.finishing = undefined; this.status("idle"); }
    })();
    return this.finishing;
  }
}
