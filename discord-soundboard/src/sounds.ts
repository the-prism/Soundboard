import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { watch } from 'node:fs';
import { access, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import path from 'node:path';

// ffmpeg-static ships an FFmpeg binary, so nobody has to install FFmpeg themselves.
// (Loaded with require because its type definitions don't match how Node imports it.)
const ffmpegPath = createRequire(import.meta.url)('ffmpeg-static') as string | null;

const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.wav', '.ogg', '.opus', '.flac', '.m4a', '.aac', '.webm', '.mp4',
]);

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

  /** Scans the folder again. Calls made during a scan are merged into one follow-up scan. */
  rescan(): Promise<void> {
    if (this.scanning) {
      this.scanQueued = true;
      return this.scanning;
    }
    this.scanning = this.scan()
      .catch((err) => console.error('[sounds] scan failed:', err))
      .finally(() => {
        this.scanning = null;
        if (this.scanQueued) {
          this.scanQueued = false;
          void this.rescan();
        }
      });
    return this.scanning;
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
        .update(`${relativePath}|${info.size}|${info.mtimeMs}|${this.normalizeVolume}`)
        .digest('hex')
        .slice(0, 16);
      const cached = path.join(this.cacheDir, `${key}.ogg`);
      cacheFilesInUse.add(path.basename(cached));

      if (this.failed.has(key)) return;
      if (!(await fileExists(cached))) {
        try {
          await convertToOpus(source, cached, this.normalizeVolume);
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

function convertToOpus(input: string, output: string, normalizeVolume: boolean): Promise<void> {
  if (!ffmpegPath) {
    return Promise.reject(new Error('ffmpeg-static has no FFmpeg build for this platform'));
  }
  const temp = `${output}.tmp`;
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vn'];
  if (normalizeVolume) args.push('-af', 'loudnorm=I=-16:TP=-1.5:LRA=11');
  args.push('-ar', '48000', '-ac', '2', '-c:a', 'libopus', '-b:a', '128k', '-f', 'ogg', temp);

  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath!, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    ffmpeg.stderr.on('data', (chunk) => (stderr += chunk));
    ffmpeg.on('error', reject);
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

function prettify(name: string): string {
  return name.replace(/[_-]+/g, ' ').trim();
}
