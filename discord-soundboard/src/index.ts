import { getVoiceConnection } from '@discordjs/voice';
import { Client, Events, GatewayIntentBits, type Guild } from 'discord.js';
import { commands, handleCommands } from './commands.js';
import { config } from './config.js';
import { Soundboard } from './soundboard.js';
import { SoundLibrary } from './sounds.js';
import { startWebServer } from './web/server.js';

const sounds = new SoundLibrary(config.soundsDir, config.cacheDir, config.normalizeVolume);

const client = new Client({
  // Guilds: channels and the server itself. GuildVoiceStates: who is in which voice channel,
  // which is also what voice connections need. Neither is a privileged intent.
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
const soundboard = new Soundboard(
  client,
  config.guildId,
  sounds,
  config.allowedRoleId,
  config.globalVolume,
  config.emptyChannelTimeoutSeconds,
  config.joinSoundId,
);
await sounds.start();
if (config.joinSoundId && !sounds.get(config.joinSoundId)) {
  throw new Error(
    `JOIN_SOUND "${config.joinSoundId}" does not match an available sound ID. Use the file path without its extension (for example "memes/airhorn"), or leave it blank.`,
  );
}
console.log(`[sounds] ${sounds.list().length} sound(s) ready from ${config.soundsDir}`);
handleCommands(client, soundboard, sounds, config);

// View Channels + Connect + Speak
const permissions = (1n << 10n) | (1n << 20n) | (1n << 21n);
const inviteUrl =
  `https://discord.com/oauth2/authorize?client_id=${config.clientId}` +
  `&scope=bot+applications.commands&permissions=${permissions}&guild_id=${config.guildId}`;

async function setUpGuild(guild: Guild) {
  // Server-specific commands show up instantly (global ones can take a while).
  await guild.commands.set(commands);
  console.log(`[bot] slash commands registered in "${guild.name}"`);
}

client.once(Events.ClientReady, async (ready) => {
  console.log(`[bot] logged in as ${ready.user.tag}`);
  const guild = ready.guilds.cache.get(config.guildId);
  if (guild) {
    await setUpGuild(guild).catch((err) => console.error('[bot] registering commands failed:', err));
  } else {
    console.warn(`[bot] I'm not in the server ${config.guildId} yet. Invite me with:\n      ${inviteUrl}`);
  }
});

client.on(Events.GuildCreate, (guild) => {
  if (guild.id === config.guildId) {
    setUpGuild(guild).catch((err) => console.error('[bot] registering commands failed:', err));
  }
});

try {
  await client.login(config.token);
} catch (err) {
  console.error(`[bot] couldn't log in to Discord: ${(err as Error).message}`);
  if ((err as { code?: string }).code === 'TokenInvalid') {
    console.error('      Check DISCORD_TOKEN in .env (Developer Portal → Bot → Reset Token).');
  }
  process.exit(1);
}
const web = await startWebServer(soundboard, sounds, config);
console.log(`[web] control panel running at ${config.publicUrl}`);
if (config.disableAuth) {
  console.warn('[web] DISABLE_AUTH is on: anyone who can reach the panel can control the bot.');
}

async function shutdown() {
  console.log('Shutting down…');
  getVoiceConnection(config.guildId)?.destroy();
  await web.close();
  await client.destroy();
  process.exit(0);
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
