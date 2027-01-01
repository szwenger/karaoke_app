const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { paths } = require('./paths');
const { log } = require('./log');

// Prepares song files for the TV app (src/tvPlayer.js). A file goes out unchanged if the
// TV can play it; otherwise only the track that doesn't fit is converted, into a cache.

const DEFAULT_CACHE_GB = 10;
const CONVERT_TIMEOUT_MS = 60 * 60_000; // a 4K song can take longer than the song itself on a small NAS

// The names Android uses for its decoders. An unknown format is reported as it is and the
// TV then says it can't play it, so it gets converted.
const VIDEO_MIME = { h264: 'video/avc', hevc: 'video/hevc', vp9: 'video/x-vnd.on2.vp9', vp8: 'video/x-vnd.on2.vp8', av1: 'video/av01', mpeg4: 'video/mp4v-es', mpeg2video: 'video/mpeg2' };
const AUDIO_MIME = { aac: 'audio/mp4a-latm', mp3: 'audio/mpeg', opus: 'audio/opus', vorbis: 'audio/vorbis', flac: 'audio/flac', ac3: 'audio/ac3', eac3: 'audio/eac3' };
// Android's MediaCodecInfo.CodecProfileLevel numbers, only for the 10-bit profiles many TVs can't play.
const PROFILE = { 'h264 High 10': 16, 'hevc Main 10': 2, 'vp9 Profile 2': 4 };

const TO_H264 = ['-vf', "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-g', '60'];
const TO_AAC = ['-c:a', 'aac', '-b:a', '256k', '-ac', '2'];

function runTool(cmd, args, { signal, timeout }) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 1e7, signal, timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr).trim().slice(-300) || err.message));
      else resolve(stdout);
    });
  });
}

function parseFormats(probeJson) {
  const { streams = [] } = JSON.parse(probeJson);
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');
  if (!v && !a) throw new Error('no sound and no picture in this file');
  const [n, d] = (v?.avg_frame_rate || '0/1').split('/').map(Number);
  return {
    video: v ? { mime: VIDEO_MIME[v.codec_name] || v.codec_name, width: v.width, height: v.height, fps: d ? Math.round(n / d) : 0, profile: PROFILE[`${v.codec_name} ${v.profile}`] || 0 } : null,
    audio: a ? { mime: AUDIO_MIME[a.codec_name] || a.codec_name, channels: a.channels, rate: Number(a.sample_rate) } : null,
  };
}

class TvMedia {
  #dir;
  #maxBytes;
  #run;
  #formats = new Map(); // file -> promise
  #jobs = new Map(); // converted file -> { file, promise, abort }, running only
  #sources = new Map(); // converted file -> song file, to protect the ones still wanted
  #wanted = [];
  #counter = 0;

  constructor({ dir = path.join(paths.cacheDir, 'tv'), maxBytes = (Number(process.env.KARAOKE_TV_CACHE_GB) || DEFAULT_CACHE_GB) * 1e9, run = runTool } = {}) {
    this.#dir = dir;
    this.#maxBytes = maxBytes;
    this.#run = run;
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.part')) fs.rmSync(path.join(dir, name), { force: true }); // left over from a crash
    }
  }

  // { video, audio }, each null if the file has none.
  formats(file) {
    if (!this.#formats.has(file)) {
      const promise = this.#run('ffprobe', ['-v', 'error', '-of', 'json', '-show_entries',
        'stream=codec_type,codec_name,profile,width,height,avg_frame_rate,channels,sample_rate:stream_disposition=attached_pic', file], { timeout: 30_000 }).then(parseFormats);
      this.#formats.set(file, promise);
      promise.catch(() => this.#formats.delete(file));
    }
    return this.#formats.get(file);
  }

  // Resolves the path of a file the TV can play. convertVideo/convertAudio: which track doesn't fit.
  async prepare(file, { convertVideo, convertAudio }) {
    if (!convertVideo && !convertAudio) return file;
    const { size, mtimeMs } = await fs.promises.stat(file);
    const key = crypto.createHash('sha1').update(`${file}|${size}|${mtimeMs}`).digest('hex');
    const out = path.join(this.#dir, `${key}-${convertVideo ? 'h264' : 'copy'}-${convertAudio ? 'aac' : 'copy'}.mkv`);
    this.#sources.set(out, file);
    const running = this.#jobs.get(out);
    if (running) return running.promise;
    if (fs.existsSync(out)) {
      const now = new Date();
      await fs.promises.utimes(out, now, now).catch(() => {}); // the oldest are deleted first
      return out;
    }
    const abort = new AbortController();
    const promise = this.#convert(file, out, { convertVideo, convertAudio }, abort.signal)
      .finally(() => { if (this.#jobs.get(out)?.promise === promise) this.#jobs.delete(out); });
    this.#jobs.set(out, { file, promise, abort });
    return promise;
  }

  // Stops converting songs nobody is waiting for any more (skipped, or removed from the queue).
  setWanted(files) {
    this.#wanted = files;
    for (const [out, job] of this.#jobs) {
      if (files.includes(job.file)) continue;
      this.#jobs.delete(out);
      job.abort.abort();
    }
  }

  async #convert(file, out, { convertVideo, convertAudio }, signal) {
    const startedAt = Date.now();
    const part = `${out}.${++this.#counter}.part`;
    try {
      // V (capital) leaves cover pictures out.
      await this.#run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', file, '-map', '0:V:0?', '-map', '0:a:0?',
        ...(convertVideo ? TO_H264 : ['-c:v', 'copy']), ...(convertAudio ? TO_AAC : ['-c:a', 'copy']), '-f', 'matroska', part], { signal, timeout: CONVERT_TIMEOUT_MS });
      await fs.promises.rename(part, out);
    } catch (err) {
      await fs.promises.rm(part, { force: true }).catch(() => {});
      throw err;
    }
    log.info(`Converted for the TV in ${((Date.now() - startedAt) / 1000).toFixed(1)} s: ${path.basename(file)}`);
    await this.#trim(out);
    return out;
  }

  async #trim(justMade) {
    const files = [];
    for (const name of await fs.promises.readdir(this.#dir)) {
      if (!name.endsWith('.mkv')) continue;
      const file = path.join(this.#dir, name);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (stat) files.push({ file, size: stat.size, usedAt: stat.mtimeMs });
    }
    let total = files.reduce((sum, f) => sum + f.size, 0);
    for (const { file, size } of files.sort((a, b) => a.usedAt - b.usedAt)) {
      if (total <= this.#maxBytes) return;
      if (file === justMade || this.#wanted.includes(this.#sources.get(file))) continue;
      const deleted = await fs.promises.rm(file).then(() => true, () => false); // still being sent, on Windows
      if (!deleted) continue;
      this.#sources.delete(file);
      total -= size;
    }
  }
}

module.exports = { TvMedia, parseFormats };
