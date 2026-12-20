/**
 * "Unban" button on ban log messages.
 *
 * Lets a moderator undo a ban straight from the log channel. The same rules as
 * /unban apply: server only, and only administrators (or the bot owner) may use it.
 *
 * @module utils/unbanButton
 */

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');

const logger = require('./logger');
const { hasAdminPermission } = require('./permissions');
const { liftBan } = require('./unban');

/** Prefix of the button's custom ID; the user ID follows it. */
const UNBAN_PREFIX = 'unban:';
/** Regex to validate Discord snowflake IDs (17-19 digits) */
const DISCORD_ID_REGEX = /^\d{17,19}$/;

/**
 * Row with a single unban button for the given user.
 *
 * @param {string} userId - Banned user's ID
 * @param {{appealsUrl?: string|null}} [options] - Adds a link to the appeal page, for servers that accept appeals
 * @returns {import('discord.js').ActionRowBuilder}
 */
function createUnbanRow(userId, { appealsUrl = null } = {}) {
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${UNBAN_PREFIX}${userId}`)
            .setLabel('Unban')
            .setEmoji('↩️')
            .setStyle(ButtonStyle.Secondary),
    );
    // Moderators can copy it to the banned person; link buttons need no handling.
    if (/^https:\/\//.test(appealsUrl || '')) {
        row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Appeal page').setURL(appealsUrl));
    }
    return row;
}

/** Row showing that the ban was lifted; the button can no longer be pressed. */
function createUnbannedRow(moderatorName) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('unbanned')
            .setLabel(`Unbanned by ${moderatorName}`.slice(0, 80))
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
    );
}

/**
 * Handle a press of an unban button.
 *
 * @param {import('discord.js').ButtonInteraction} interaction - Button interaction
 * @returns {Promise<void>}
 */
async function handleUnbanButton(interaction) {
    const userId = interaction.customId.slice(UNBAN_PREFIX.length);
    const ephemeral = content => interaction.reply({ content, flags: [MessageFlags.Ephemeral] });

    if (!interaction.inGuild() || !hasAdminPermission(interaction.member)) {
        return ephemeral('❌ You do not have permission to unban users.');
    }
    if (!DISCORD_ID_REGEX.test(userId)) {
        return ephemeral('❌ This button is not valid.');
    }

    try {
        // If someone already lifted it, just show the final state.
        const result = await liftBan(interaction.guild, userId, {
            actorId: interaction.user.id,
            reason: `Unbanned by ${interaction.user.tag} (${interaction.user.id}) via VoidSentry`,
            detail: `user ${userId} unbanned (with the log button)`,
        });
        if (result === 'unbanned') logger.info(`${interaction.user.tag} unbanned ${userId} in ${interaction.guild.name} from the log button.`);
    } catch (error) {
        logger.error(`Failed to unban ${userId} in guild ${interaction.guild.id} from the log button.`, error);
        return ephemeral('❌ Failed to unban. Check that I have the **Ban Members** permission.');
    }

    await interaction.update({ components: [createUnbannedRow(interaction.user.username)] });
}

module.exports = { UNBAN_PREFIX, createUnbanRow, handleUnbanButton };
