import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createWriteStream, watch } from 'node:fs';
import { access, link, mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';

// ffmpeg-static ships an FFmpeg binary, so nobody has to install FFmpeg themselves.
// (Loaded with require because its type definitions don't match how Node imports it.)
const ffmpegPath = createRequire(import.meta.url)('ffmpeg-static') as string | null;

const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.wav', '.ogg', '.opus', '.flac', '.m4a', '.aac', '.webm', '.mp4',
]);
const OPUS_CACHE_VERSION = 'opus-static-normalization-v2';

export class SoundUploadError extends Error {}
export class SoundUploadTooLargeError extends SoundUploadError {}

export interface Sound {
  /** Stable id from the file path, e.g. "memes/airhorn". */
  id: string;
  /** Display name, e.g. "airhorn". */
  name: string;
  /** Sub-folder name, or "" for files directly in the sounds folder. */
  category: string;
  /** Path of the converted Ogg/Opus copy that gets streamed to Discord. */
  file: string;
}

/**
 * Watches the sounds folder and keeps a converted copy of every clip in Ogg/Opus,
 * the format Discord voice uses. Playing those copies needs no transcoding at all,
 * so a button press starts the sound almost instantly.
 */
export class SoundLibrary extends EventEmitter<{ change: [] }> {
  private sounds = new Map<string, Sound>();
  /** Files FFmpeg couldn't read, so they aren't retried (and logged) on every scan. */
  private readonly failed = new Set<string>();
  private scanning: Promise<void> | null = null;
  private scanQueued = false;
  private activeCacheFile: string | null = null;
  private playbackVolumePercent = 25;

  constructor(
    private readonly soundsDir: string,
    private readonly cacheDir: string,
    private readonly normalizeVolume: boolean,
  ) {
    super();
  }

  async start(): Promise<void> {
    await mkdir(this.soundsDir, { recursive: true });
    await mkdir(this.cacheDir, { recursive: true });
    await this.rescan();
    this.watchFolder();
  }

  list(): Sound[] {
    return [...this.sounds.values()].sort(
      (a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name),
    );
  }

  get(id: string): Sound | undefined {
    return this.sounds.get(id);
  }

  setPlaybackVolume(percent: number): void {
    this.playbackVolumePercent = percent;
  }

  setActiveCacheFile(file: string | null): void {
    this.activeCacheFile = file;
  }

  async uploadSound(filename: string, input: Readable & { truncated?: boolean }): Promise<Sound> {
    const basename = path.basename(filename.replaceAll('\\', '/')).trim();
    const originalExtension = path.extname(basename);
    const extension = originalExtension.toLowerCase();
    const name = basename
      .slice(0, basename.length - originalExtension.length)
      .replace(/[^\p{L}\p{N} _.-]/gu, '_')
      .replace(/[ .]+$/u, '')
      .trim();
    if (!AUDIO_EXTENSIONS.has(extension)) {
      return rejectUpload(
        input,
        'Unsupported audio type. Upload an MP3, WAV, OGG, OPUS, FLAC, M4A, AAC, WebM, or MP4 file.',
      );
    }
    if (!name || name.length > 120) {
      return rejectUpload(input, 'The filename must have a name no longer than 120 characters.');
    }

    const id = name;
    if (this.sounds.has(id)) return rejectUpload(input, `A sound named "${name}" already exists.`);

    const destination = path.join(this.soundsDir, `${name}${extension}`);
    const temporary = path.join(this.soundsDir, `.upload-${randomUUID()}`);
    try {
      await pipeline(input, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      if (input.truncated) throw new SoundUploadTooLargeError('The upload exceeds the 25 MB file limit.');
      try {
        await link(temporary, destination);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new SoundUploadError(`A sound named "${name}" already exists.`);
        }
        throw err;
      }
    } finally {
      await rm(temporary, { force: true });
    }

    await this.rescan();
    const sound = this.sounds.get(id);
    if (!sound) {
      await unlink(destination).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
      await this.rescan();
      throw new SoundUploadError('That file could not be decoded as audio. Check that it is a valid sound file.');
    }
    return sound;
  }

  /** Scans the folder again. Calls made during a scan are merged into one follow-up scan. */
  rescan(): Promise<void> {
    this.scanQueued = true;
    this.scanning ??= this.runQueuedScans();
    return this.scanning;
  }

  private async runQueuedScans(): Promise<void> {
    try {
      while (this.scanQueued) {
        this.scanQueued = false;
        try {
          await this.scan();
        } catch (err) {
          console.error('[sounds] scan failed:', err);
        }
      }
    } finally {
      this.scanning = null;
    }
  }

  private async scan(): Promise<void> {
    const files = await findAudioFiles(this.soundsDir);
    const next = new Map<string, Sound>();
    const cacheFilesInUse = new Set<string>();

    await runWithConcurrency(files, Math.min(4, availableParallelism()), async (relativePath) => {
      const source = path.join(this.soundsDir, relativePath);
      const info = await stat(source);
      // The cache name changes whenever the source file changes, so edits are picked up.
      const key = createHash('sha1')
        .update(
          `${OPUS_CACHE_VERSION}|${relativePath}|${info.size}|${info.mtimeMs}|${this.normalizeVolume}|${this.playbackVolumePercent}`,
        )
        .digest('hex')
        .slice(0, 16);
      const cached = path.join(this.cacheDir, `${key}.ogg`);
      cacheFilesInUse.add(path.basename(cached));

      if (this.failed.has(key)) return;
      if (!(await fileExists(cached))) {
        try {
          await convertToOpus(source, cached, this.normalizeVolume, this.playbackVolumePercent);
          console.log(`[sounds] converted ${relativePath}`);
        } catch (err) {
          this.failed.add(key);
          console.warn(`[sounds] skipped ${relativePath}: ${(err as Error).message}`);
          return;
        }
      }

      const id = relativePath
        .slice(0, -path.extname(relativePath).length)
        .split(path.sep)
        .join('/');
      if (next.has(id)) {
        console.warn(`[sounds] skipped ${relativePath}: another file is already named "${id}"`);
        return;
      }
      const parts = id.split('/');
      next.set(id, {
        id,
        name: prettify(parts[parts.length - 1]),
        category: parts.length > 1 ? prettify(parts[0]) : '',
        file: cached,
      });
    });

    if (this.activeCacheFile) cacheFilesInUse.add(path.basename(this.activeCacheFile));

    // Delete converted copies of files that were removed or changed.
    for (const entry of await readdir(this.cacheDir)) {
      if (!cacheFilesInUse.has(entry)) {
        await rm(path.join(this.cacheDir, entry), { force: true });
      }
    }

    this.sounds = next;
    this.emit('change');
  }

  private watchFolder(): void {
    let timer: NodeJS.Timeout | undefined;
    try {
      const watcher = watch(this.soundsDir, { recursive: true }, () => {
        // Wait for copies to finish before scanning.
        clearTimeout(timer);
        timer = setTimeout(() => void this.rescan(), 1000);
      });
      watcher.on('error', (err) => console.warn('[sounds] stopped watching the folder:', err.message));
    } catch (err) {
      console.warn(
        `[sounds] can't watch the folder (${(err as Error).message}); restart to pick up new sounds`,
      );
    }
  }
}

/** Audio files in the folder and one level of sub-folders (sub-folders become categories). */
async function findAudioFiles(root: string): Promise<string[]> {
  const results: string[] = [];
  const isAudio = (name: string) =>
    !name.startsWith('.') && AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase());

  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && isAudio(entry.name)) {
      results.push(entry.name);
    } else if (entry.isDirectory() && !entry.name.startsWith('.')) {
      for (const child of await readdir(path.join(root, entry.name), { withFileTypes: true })) {
        if (child.isFile() && isAudio(child.name)) results.push(path.join(entry.name, child.name));
      }
    }
  }
  return results;
}

function convertToOpus(
  input: string,
  output: string,
  normalizeVolume: boolean,
  playbackVolumePercent: number,
): Promise<void> {
  if (!ffmpegPath) {
    return Promise.reject(new Error('ffmpeg-static has no FFmpeg build for this platform'));
  }
  const normalize = normalizeVolume
    ? measurePeakSafeNormalization(input)
    : Promise.resolve(0);

  return normalize.then((normalizationGainDb) => {
    const temp = `${output}.tmp`;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input,
      '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1', '-vn',
      '-af', `volume=${normalizationGainDb}dB,volume=${playbackVolumePercent / 100}`,
      '-ar', '48000', '-ac', '2', '-c:a', 'libopus', '-application', 'audio',
      '-frame_duration', '20', '-b:a', '128k', '-f', 'ogg', temp,
    ];

    return new Promise<void>((resolve, reject) => {
      const ffmpeg = spawn(ffmpegPath!, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      ffmpeg.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-16_384)));
      ffmpeg.on('error', (err) => {
        void rm(temp, { force: true });
        reject(err);
      });
      ffmpeg.on('close', (code) => {
        if (code === 0) {
          rename(temp, output).then(resolve, reject);
        } else {
          void rm(temp, { force: true });
          const lastLine = stderr.trim().split('\n').pop();
          reject(new Error(lastLine || `FFmpeg exited with code ${code}`));
        }
      });
    });
  });
}

function measurePeakSafeNormalization(input: string): Promise<number> {
  if (!ffmpegPath) {
    return Promise.reject(new Error('ffmpeg-static has no FFmpeg build for this platform'));
  }

  const args = [
    '-hide_banner', '-loglevel', 'info', '-nostats', '-nostdin', '-i', input,
    '-map', '0:a:0', '-vn',
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json',
    '-f', 'null', '-',
  ];

  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath!, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    ffmpeg.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-16_384)));
    ffmpeg.on('error', reject);
    ffmpeg.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim().split('\n').pop() || `FFmpeg exited with code ${code}`));
        return;
      }

      const json = [...stderr.matchAll(/\{\s*"input_i"[\s\S]*?\}/g)].at(-1)?.[0];
      if (!json) {
        reject(new Error('FFmpeg did not return loudness measurements'));
        return;
      }

      let measurement: unknown;
      try {
        measurement = JSON.parse(json);
      } catch (err) {
        reject(new Error(`Could not read FFmpeg loudness measurements: ${(err as Error).message}`));
        return;
      }
      if (
        typeof measurement !== 'object' ||
        measurement === null ||
        !('input_i' in measurement) ||
        !('input_tp' in measurement) ||
        typeof measurement.input_i !== 'string' ||
        typeof measurement.input_tp !== 'string'
      ) {
        reject(new Error('FFmpeg returned invalid loudness measurements'));
        return;
      }

      const integrated = Number(measurement.input_i);
      const truePeak = Number(measurement.input_tp);
      const safeGains = [
        Number.isFinite(integrated) ? -16 - integrated : Number.POSITIVE_INFINITY,
        Number.isFinite(truePeak) ? -1.5 - truePeak : Number.POSITIVE_INFINITY,
      ];
      const gain = Math.min(...safeGains);
      resolve(Number.isFinite(gain) ? gain : 0);
    });
  });
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      await worker(items[index++]);
    }
  });
  await Promise.all(lanes);
}

function fileExists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false);
}

async function rejectUpload(input: Readable, message: string): Promise<never> {
  input.resume();
  await finished(input);
  throw new SoundUploadError(message);
}

function prettify(name: string): string {
  return name.replace(/[_-]+/g, ' ').trim();
}
