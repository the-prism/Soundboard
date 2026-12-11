import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  type VoiceConnection,
} from '@discordjs/voice';
import {
  ChannelType,
  Events,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type GuildMember,
  type VoiceChannel,
} from 'discord.js';
import type { SoundLibrary } from './sounds.js';

const OPUS_SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

/** Who triggered an action. `null` means a trusted caller (web panel with DISABLE_AUTH). */
export type Actor = { id: string; name: string } | null;

export interface NowPlaying {
  soundId: string;
  name: string;
  by: string;
}

export interface PanelState {
  guildName: string | null;
  connection: {
    status: 'disconnected' | 'connecting' | 'connected';
    channelId: string | null;
    channelName: string | null;
  };
  channels: { id: string; name: string; members: number; joinable: boolean }[];
  sounds: { id: string; name: string; category: string }[];
  nowPlaying: NowPlaying | null;
}

export type AccessCheck =
  | { ok: true; displayName: string }
  | { ok: false; reason: 'not-member' | 'missing-role' };

/** An error whose message is safe to show to the person who caused it. */
export class UserError extends Error {}

/** Everything the bot can do in voice. Slash commands and the web panel both go through here. */
export class Soundboard extends EventEmitter<{ change: [] }> {
  private readonly player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Stop },
  });
  private readonly watchedConnections = new WeakSet<VoiceConnection>();
  private emptyChannelTimer: NodeJS.Timeout | null = null;
  private nowPlaying: NowPlaying | null = null;

  constructor(
    private readonly client: Client,
    private readonly guildId: string,
    private readonly sounds: SoundLibrary,
    private readonly allowedRoleId: string | null,
    globalVolume: number,
    private readonly emptyChannelTimeoutSeconds: number,
    private readonly joinSoundId: string | null,
  ) {
    super();
    sounds.setPlaybackVolume(globalVolume);

    this.player.on('stateChange', (oldState, newState) => {
      // Clear "now playing" when that clip ends (not when another clip replaces it).
      if (
        newState.status === AudioPlayerStatus.Idle &&
        oldState.status !== AudioPlayerStatus.Idle &&
        oldState.resource.metadata === this.nowPlaying
      ) {
        this.nowPlaying = null;
        this.sounds.setActiveCacheFile(null);
        void this.sounds.rescan();
        this.emit('change');
      }
    });
    this.player.on('error', (err) => console.error('[voice] playback error:', err.message));

    sounds.on('change', () => this.emit('change'));

    // Keep channel lists and member counts on the panel up to date.
    const changedInGuild = (guildId: string | null | undefined) => {
      if (guildId === this.guildId) this.emit('change');
    };
    client.on(Events.VoiceStateUpdate, (_old, state) => {
      changedInGuild(state.guild.id);
      if (state.guild.id === this.guildId) this.checkEmptyChannel();
    });
    client.on(Events.ChannelCreate, (channel) => changedInGuild(channel.guildId));
    client.on(Events.ChannelDelete, (channel) => changedInGuild('guildId' in channel ? channel.guildId : null));
    client.on(Events.ChannelUpdate, (_old, channel) => changedInGuild('guildId' in channel ? channel.guildId : null));
  }

  // ---------------------------------------------------------------- actions

  async join(channelId: string, actor: Actor): Promise<void> {
    const guild = this.requireGuild();
    const channel = guild.channels.cache.get(channelId);
    if (!channel || channel.type !== ChannelType.GuildVoice) {
      throw new UserError('That voice channel no longer exists.');
    }
    this.assertActorCanUse(channel, actor);
    if (!channel.joinable || !this.botCanSpeak(channel)) {
      throw new UserError(`I don't have permission to join and speak in ${channel.name}.`);
    }

    const existing = this.connection();
    if (existing?.joinConfig.channelId === channelId) return;

    // Reuses the existing connection (moving channels) if there is one.
    const connection = joinVoiceChannel({
      channelId,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    this.watchConnection(connection);
    connection.subscribe(this.player);
    this.emit('change');

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      throw new UserError(`Couldn't connect to ${channel.name}. Check the bot's logs.`);
    }
    if (this.joinSoundId) this.startPlayback(this.joinSoundId, 'Auto-join');
    this.checkEmptyChannel();
  }

  leave(actor: Actor): void {
    const connection = this.connection();
    if (!connection) throw new UserError("I'm not in a voice channel.");
    this.assertActorCanUseCurrentChannel(actor);
    this.clearEmptyChannelTimer();
    connection.destroy();
  }

  play(soundId: string, actor: Actor): NowPlaying {
    if (!this.connection()) throw new UserError('Pick a voice channel and join it first.');
    this.assertActorCanUseCurrentChannel(actor);
    return this.startPlayback(soundId, actor?.name ?? 'Web panel');
  }

  private startPlayback(soundId: string, by: string): NowPlaying {
    const sound = this.sounds.get(soundId);
    if (!sound) throw new UserError('That sound no longer exists.');
    const nowPlaying: NowPlaying = { soundId: sound.id, name: sound.name, by };
    // The cache already contains the selected volume, so playback only demuxes Opus packets.
    const resource = createAudioResource(createReadStream(sound.file), {
      inputType: StreamType.OggOpus,
      metadata: nowPlaying,
    });
    this.nowPlaying = nowPlaying;
    this.sounds.setActiveCacheFile(sound.file);
    this.player.play(resource); // Replaces whatever was playing.
    this.emit('change');
    return nowPlaying;
  }

  stop(actor: Actor): void {
    const connection = this.connection();
    if (connection) this.assertActorCanUseCurrentChannel(actor);
    this.nowPlaying = null;
    this.sounds.setActiveCacheFile(null);
    this.player.stop(true);
    // Replace any packet already prepared for the connection's next dispatch.
    connection?.prepareAudioPacket(OPUS_SILENCE_FRAME);
    void this.sounds.rescan();
    this.emit('change');
  }

  /** Can this Discord user use the web panel? Also refreshes the cached member. */
  async checkAccess(userId: string): Promise<AccessCheck> {
    const guild = this.client.guilds.cache.get(this.guildId);
    const member = await guild?.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) return { ok: false, reason: 'not-member' };
    if (this.allowedRoleId && !member.roles.cache.has(this.allowedRoleId)) {
      return { ok: false, reason: 'missing-role' };
    }
    return { ok: true, displayName: member.displayName };
  }

  // ---------------------------------------------------------------- state

  /** Snapshot for the web panel. With an actor, only channels they can see are listed. */
  getState(actor: Actor): PanelState {
    const guild = this.client.guilds.cache.get(this.guildId);
    const connection = this.connection();
    const connectedId = connection?.joinConfig.channelId ?? null;

    const visible = (guild ? [...guild.channels.cache.values()] : [])
      .filter((c): c is VoiceChannel => c.type === ChannelType.GuildVoice)
      .filter((c) => this.actorCanUse(c, actor))
      .sort(
        (a, b) =>
          (a.parent?.rawPosition ?? -1) - (b.parent?.rawPosition ?? -1) ||
          a.rawPosition - b.rawPosition,
      );

    const connectedChannel = connectedId ? guild?.channels.cache.get(connectedId) : undefined;
    const connectedVisible = visible.some((c) => c.id === connectedId);

    return {
      guildName: guild?.name ?? null,
      connection: {
        status: connectionStatus(connection),
        channelId: connectedVisible ? connectedId : null,
        channelName: !connectedChannel ? null : connectedVisible ? connectedChannel.name : 'a private channel',
      },
      channels: visible.map((c) => ({
        id: c.id,
        name: c.name,
        members: guild!.voiceStates.cache.filter(
          (s) => s.channelId === c.id && s.id !== this.client.user?.id,
        ).size,
        joinable: c.joinable && this.botCanSpeak(c),
      })),
      sounds: this.sounds.list().map(({ id, name, category }) => ({ id, name, category })),
      nowPlaying: this.nowPlaying,
    };
  }

  // ---------------------------------------------------------------- helpers

  private connection(): VoiceConnection | undefined {
    const connection = getVoiceConnection(this.guildId);
    return connection?.state.status === VoiceConnectionStatus.Destroyed ? undefined : connection;
  }

  private requireGuild(): Guild {
    const guild = this.client.guilds.cache.get(this.guildId);
    if (!guild) throw new UserError('The bot is not in the server set as GUILD_ID.');
    return guild;
  }

  private botCanSpeak(channel: VoiceChannel): boolean {
    const me = channel.guild.members.me;
    return !!me && channel.permissionsFor(me).has(PermissionFlagsBits.Speak);
  }

  /** People can only control the bot in channels they could join themselves. */
  private actorCanUse(channel: VoiceChannel, actor: Actor): boolean {
    if (!actor) return true;
    const member: GuildMember | undefined = channel.guild.members.cache.get(actor.id);
    return (
      !!member &&
      channel.permissionsFor(member).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])
    );
  }

  private assertActorCanUse(channel: VoiceChannel, actor: Actor): void {
    if (!this.actorCanUse(channel, actor)) {
      throw new UserError("You don't have access to that voice channel.");
    }
  }

  private assertActorCanUseCurrentChannel(actor: Actor): void {
    const channelId = this.connection()?.joinConfig.channelId;
    const channel = channelId ? this.client.channels.cache.get(channelId) : undefined;
    if (channel?.type === ChannelType.GuildVoice) this.assertActorCanUse(channel, actor);
  }

  private clearEmptyChannelTimer(): void {
    if (this.emptyChannelTimer) {
      clearTimeout(this.emptyChannelTimer);
      this.emptyChannelTimer = null;
    }
  }

  private checkEmptyChannel(): void {
    const connection = this.connection();
    const channelId = connection?.joinConfig.channelId;
    const guild = this.client.guilds.cache.get(this.guildId);
    if (!connection || !channelId || !guild) {
      this.clearEmptyChannelTimer();
      return;
    }

    const hasOtherMember = [...guild.voiceStates.cache.values()].some(
      (state) => state.channelId === channelId && state.id !== this.client.user?.id,
    );
    if (hasOtherMember) {
      this.clearEmptyChannelTimer();
      return;
    }

    if (this.emptyChannelTimer) return;
    this.emptyChannelTimer = setTimeout(() => {
      this.emptyChannelTimer = null;

      const current = this.connection();
      if (current?.joinConfig.channelId !== channelId) {
        this.checkEmptyChannel();
        return;
      }

      const stillEmpty = ![...guild.voiceStates.cache.values()].some(
        (state) => state.channelId === channelId && state.id !== this.client.user?.id,
      );
      if (stillEmpty) {
        console.log(`[voice] leaving empty voice channel ${channelId} after 30 seconds`);
        current.destroy();
      } else {
        this.checkEmptyChannel();
      }
    }, this.emptyChannelTimeoutSeconds * 1_000);
  }

  private watchConnection(connection: VoiceConnection): void {
    if (this.watchedConnections.has(connection)) return;
    this.watchedConnections.add(connection);

    connection.on('stateChange', (oldState, newState) => {
      if (oldState.status !== newState.status) this.emit('change');
      if (newState.status === VoiceConnectionStatus.Ready) this.checkEmptyChannel();
      if (newState.status === VoiceConnectionStatus.Destroyed) {
        this.clearEmptyChannelTimer();
        this.nowPlaying = null;
        this.sounds.setActiveCacheFile(null);
        this.player.stop(true);
        void this.sounds.rescan();
      }
    });

    // Recommended pattern from the discord.js guide: if Discord drops us, give it a few
    // seconds to reconnect (this also happens when someone drags the bot to another
    // channel), otherwise clean up.
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      }
    });

    connection.on('error', (err) => console.error('[voice] connection error:', err.message));
  }
}

function connectionStatus(connection: VoiceConnection | undefined): PanelState['connection']['status'] {
  if (!connection) return 'disconnected';
  return connection.state.status === VoiceConnectionStatus.Ready ? 'connected' : 'connecting';
}
