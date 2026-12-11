import { existsSync } from 'node:fs';
import path from 'node:path';

// Node 22 can read .env files natively, so no dotenv dependency is needed.
if (existsSync('.env')) process.loadEnvFile('.env');

function read(name: string): string {
  return process.env[name]?.trim() ?? '';
}

function required(name: string): string {
  const value = read(name);
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in (see README.md).`);
    process.exit(1);
  }
  return value;
}

function flag(name: string, fallback: boolean): boolean {
  const value = read(name).toLowerCase();
  if (!value) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value);
}

function percentage(name: string, fallback: number): number {
  const value = read(name);
  if (!value) return fallback;
  const percent = Number(value);
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new Error(`${name} must be a whole number from 0 to 100.`);
  }
  return percent;
}

function positiveSeconds(name: string, fallback: number): number {
  const value = read(name);
  if (!value) return fallback;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 2_147_483) {
    throw new Error(`${name} must be a whole number from 1 to 2147483.`);
  }
  return seconds;
}

const disableAuth = flag('DISABLE_AUTH', false);
const port = Number(read('PORT') || 3000);

export const config = {
  /** Bot token from the Developer Portal (Bot tab). */
  token: required('DISCORD_TOKEN'),
  /** Application ID (General Information tab). Also the OAuth2 client ID. */
  clientId: required('DISCORD_CLIENT_ID'),
  /** OAuth2 client secret, used for "Log in with Discord" on the web panel. */
  clientSecret: disableAuth ? read('DISCORD_CLIENT_SECRET') : required('DISCORD_CLIENT_SECRET'),
  /** The one server this soundboard works in. */
  guildId: required('GUILD_ID'),
  /** Optional: only members with this role may use the web panel. */
  allowedRoleId: read('ALLOWED_ROLE_ID') || null,

  host: read('HOST') || '0.0.0.0',
  port,
  /** The address people type in their browser. Must match the OAuth2 redirect you register. */
  publicUrl: (read('PUBLIC_URL') || `http://localhost:${port}`).replace(/\/+$/, ''),
  disableAuth,

  soundsDir: path.resolve(read('SOUNDS_DIR') || 'sounds'),
  cacheDir: path.resolve(read('CACHE_DIR') || '.cache/sounds'),
  enableFileUpload: flag('ENABLE_FILE_UPLOAD', true),
  globalVolume: percentage('GLOBAL_VOLUME', 25),
  /** Even out loudness so quiet and loud clips play at a similar volume. */
  normalizeVolume: flag('NORMALIZE_VOLUME', true),
  emptyChannelTimeoutSeconds: positiveSeconds('EMPTY_CHANNEL_TIMEOUT_SECONDS', 30),
  /** Optional sound ID to play after joining a voice channel. */
  joinSoundId: read('JOIN_SOUND') || null,
};

export type Config = typeof config;
