import {
  ChatInputCommandInteraction,
  Client,
  InteractionContextType,
  SlashCommandBuilder,
} from 'discord.js'
import {
  COMPONENTS_V2_EPHEMERAL_FLAGS,
  createErrorPanel,
  createSuccessPanel,
} from '../utils/componentsV2'
import { sendErrorLog } from '../utils/errorLogging'
import { setTranscriptDmOptOut } from '../utils/tickets/transcriptDmOptOut'

export const command = new SlashCommandBuilder()
  .setName('transcript-dms')
  .setDescription('Choose whether ticket transcripts are sent to your DMs')
  .addStringOption((option) =>
    option
      .setName('setting')
      .setDescription('Turn transcript DMs on or off')
      .setRequired(true)
      .addChoices({ name: 'On', value: 'on' }, { name: 'Off', value: 'off' })
  )
  .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM)

// Registered globally so it can also be run from the bot's DMs, which is
// where the transcripts show up.
export const global = true

export const execute = async (
  client: Client,
  interaction: ChatInputCommandInteraction
): Promise<void> => {
  const optOut = interaction.options.getString('setting', true) === 'off'

  try {
    await setTranscriptDmOptOut(interaction.user.id, optOut)
  } catch (error) {
    await sendErrorLog(client, 'transcriptDms.save.failed', error, {
      userId: interaction.user.id,
      optOut,
    })
    await interaction.reply({
      components: [
        createErrorPanel(
          'Could not save your setting',
          'Something went wrong on our end. Please try again in a moment.'
        ),
      ],
      flags: COMPONENTS_V2_EPHEMERAL_FLAGS,
    })
    return
  }

  await interaction.reply({
    components: [
      optOut
        ? createSuccessPanel(
            'Transcript DMs turned off',
            "You won't be sent a transcript DM when a ticket you took part in is resolved. The transcript link is still posted in the ticket itself.\n\nUse `/transcript-dms setting:On` to turn them back on."
          )
        : createSuccessPanel(
            'Transcript DMs turned on',
            "You'll be sent a transcript DM when a ticket you took part in is resolved."
          ),
    ],
    flags: COMPONENTS_V2_EPHEMERAL_FLAGS,
  })
}
