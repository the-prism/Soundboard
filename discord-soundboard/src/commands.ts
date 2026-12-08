import {
  Events,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Client,
} from 'discord.js';
import type { Config } from './config.js';
import { UserError, type Actor, type Soundboard } from './soundboard.js';
import type { SoundLibrary } from './sounds.js';

export const commands = [
  new SlashCommandBuilder().setName('join').setDescription('Join the voice channel you are in'),
  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a sound')
    .addStringOption((option) =>
      option.setName('sound').setDescription('Sound to play').setRequired(true).setAutocomplete(true),
    ),
  new SlashCommandBuilder().setName('stop').setDescription('Stop the sound that is playing'),
  new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Set sound playback volume')
    .addIntegerOption((option) =>
      option
        .setName('percent')
        .setDescription('Volume from 0 to 100 percent')
        .setMinValue(0)
        .setMaxValue(100)
        .setRequired(true),
    ),
  new SlashCommandBuilder().setName('panel').setDescription('Get the link to the web control panel'),
].map((command) => command.toJSON());

export function handleCommands(
  client: Client,
  soundboard: Soundboard,
  sounds: SoundLibrary,
  config: Config,
): void {
  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.inCachedGuild() || interaction.guildId !== config.guildId) return;

    // Suggestions while typing /play <sound>
    if (interaction.isAutocomplete()) {
      const query = interaction.options.getFocused().toLowerCase();
      const matches = sounds
        .list()
        .filter((s) => s.id.toLowerCase().includes(query))
        .slice(0, 25)
        .map((s) => ({ name: s.category ? `${s.category} / ${s.name}` : s.name, value: s.id }));
      await interaction.respond(matches).catch(() => {});
      return;
    }

    if (!interaction.isChatInputCommand()) return;
    try {
      await run(interaction);
    } catch (err) {
      if (!(err instanceof UserError)) console.error(`[bot] /${interaction.commandName} failed:`, err);
      const content = err instanceof UserError ? err.message : 'Something went wrong. Check the bot logs.';
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(content).catch(() => {});
      } else {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
  });

  async function run(interaction: ChatInputCommandInteraction<'cached'>): Promise<void> {
    const actor: Actor = { id: interaction.user.id, name: interaction.member.displayName };
    const voiceChannel = interaction.member.voice.channel;

    switch (interaction.commandName) {
      case 'join': {
        if (!voiceChannel) throw new UserError('Join a voice channel first, then run /join.');
        // Connecting can take a few seconds, longer than Discord waits for a reply.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await soundboard.join(voiceChannel.id, actor);
        await interaction.editReply(`Joined ${voiceChannel.name}.`);
        return;
      }
      case 'leave': {
        soundboard.leave(actor);
        await interaction.reply({ content: 'Left the voice channel.', flags: MessageFlags.Ephemeral });
        return;
      }
      case 'play': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const state = soundboard.getState(null);
        // Not in voice yet? Join the caller's channel automatically.
        if (state.connection.status === 'disconnected') {
          if (!voiceChannel) throw new UserError('Join a voice channel first.');
          await soundboard.join(voiceChannel.id, actor);
        }
        const playing = soundboard.play(interaction.options.getString('sound', true), actor);
        await interaction.editReply(`Playing **${playing.name}**.`);
        return;
      }
      case 'stop': {
        soundboard.stop(actor);
        await interaction.reply({ content: 'Stopped.', flags: MessageFlags.Ephemeral });
        return;
      }
      case 'volume': {
        const percent = interaction.options.getInteger('percent', true);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await soundboard.setVolume(percent, actor);
        await interaction.editReply(`Playback volume set to ${percent}%. It will apply to the next sound.`);
        return;
      }
      case 'panel': {
        await interaction.reply({ content: `Control panel: ${config.publicUrl}`, flags: MessageFlags.Ephemeral });
        return;
      }
    }
  }
}
