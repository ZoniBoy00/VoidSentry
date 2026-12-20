/**
 * Guild create event handler.
 *
 * Leaves a server the bot owner has blocked, as soon as someone adds the bot
 * back to it.
 *
 * @module events/guildCreate
 */

const { Events } = require('discord.js');

const db = require('../utils/db');
const logger = require('../utils/logger');

/**
 * Leave the server if it is on the blocklist. Never throws.
 *
 * @param {import('discord.js').Guild} guild - Server the bot is in
 * @returns {Promise<boolean>} Whether the bot left
 */
async function leaveIfBlocked(guild) {
    try {
        const blocked = (await db.getGuildBlocks()).some(row => row.guild_id === guild.id);
        if (!blocked) return false;
        await guild.leave();
        logger.info(`Left blocked server ${guild.name} (${guild.id}).`);
        return true;
    } catch (error) {
        logger.error(`Could not check the blocklist for server ${guild.id}.`, error);
        return false;
    }
}

module.exports = {
    name: Events.GuildCreate,
    once: false,

    /**
     * @param {import('discord.js').Client} client - Discord client instance
     * @param {import('discord.js').Guild} guild - Server the bot joined
     */
    async execute(client, guild) {
        await leaveIfBlocked(guild);
    },

    leaveIfBlocked,
};
