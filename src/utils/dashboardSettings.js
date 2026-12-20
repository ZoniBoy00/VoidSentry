/**
 * Settings changes made through the website dashboard.
 *
 * The same settings as /trap-settings, with the same limits, plus checks that
 * a slash command gets from Discord itself: a channel or role must belong to
 * this server. Every request is validated in full before anything is saved, and
 * each saved change is written to the audit log with the user who made it.
 *
 * @module utils/dashboardSettings
 */

const { ChannelType, PermissionFlagsBits } = require('discord.js');

const { createWarningEmbed } = require('../embeds/warningEmbed');
const { createLogoAttachment } = require('./helpers');
const db = require('./db');
const guildSettings = require('./guildSettings');
const banProblems = require('./banProblems');
const logger = require('./logger');

const MAX_REASON_LENGTH = 500;
const MAX_PURGE_SECONDS = 604800;
const MAX_TRAP_CHANNELS = 10;
const MAX_EXEMPT_ROLES = 25;
const SNOWFLAKE = /^\d{17,20}$/;

const TEXT_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const FIELDS = [
    'logChannelId', 'banReason', 'deleteMessageSeconds', 'dryRun', 'addTrapChannel', 'removeTrapChannel', 'addExemptRole', 'removeExemptRole',
    'appealsEnabled', 'appealCooldownDays', 'unblockAppellant', 'repostWarning', 'dismissBanProblems',
    'ownerAlerts', 'appealInstructions', 'appealPingRoleId', 'appealExpireDays', 'readOnlyAccess',
];
/** Actions that are not settings: each is sent on its own and acted on straight away. */
const ACTIONS = ['repostWarning', 'dismissBanProblems'];
const MAX_APPEAL_COOLDOWN_DAYS = 365;

/** Text channels the bot may post in, for the pickers in the dashboard. */
function listChannelOptions(guild) {
    return [...guild.channels.cache.values()]
        .filter(channel => TEXT_CHANNEL_TYPES.includes(channel.type))
        .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
        .map(channel => ({ id: channel.id, name: channel.name }));
}

/** Roles that can be exempted: not @everyone and not managed by an integration. */
function listRoleOptions(guild) {
    return [...guild.roles.cache.values()]
        .filter(role => role.id !== guild.id && !role.managed)
        .sort((a, b) => b.position - a.position)
        .map(role => ({ id: role.id, name: role.name }));
}

/**
 * Whether the bot can post the trap warning in a channel. The warning is an embed
 * with the logo attached; without these permissions Discord rejects the message.
 *
 * @param {import('discord.js').GuildChannel} channel - Trap channel
 * @param {import('discord.js').GuildMember|null|undefined} me - The bot's member in the server
 * @returns {boolean}
 */
function canPostWarning(channel, me) {
    return Boolean(channel.permissionsFor?.(me)?.has([
        PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles,
    ]));
}

/** Default way to announce a new trap channel: post the warning, but do not clear the channel. */
async function postTrapWarning(channel) {
    await channel.send({ embeds: [createWarningEmbed(guildSettings.getGuildConfig(channel.guild.id))], files: [createLogoAttachment()] });
}

/**
 * Validate and apply a settings change.
 *
 * @param {import('discord.js').Guild} guild - Server being changed
 * @param {string} userId - Discord user making the change
 * @param {Object} body - Requested changes (any of FIELDS)
 * @param {{postWarning?: (channel: import('discord.js').GuildChannel) => Promise<void>}} [options] - Overridable for tests
 * @returns {Promise<{ok: true, changes: string[]} | {ok: false, error: string}>}
 */
async function applySettings(guild, userId, body, { postWarning = postTrapWarning } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Send a JSON object.' };
    const keys = Object.keys(body);
    if (keys.length === 0) return { ok: false, error: 'Nothing to change.' };
    const unknown = keys.find(key => !FIELDS.includes(key));
    if (unknown) return { ok: false, error: `Unknown setting: ${unknown.slice(0, 40)}` };

    const config = guildSettings.getGuildConfig(guild.id);
    const traps = guildSettings.listTrapChannels(guild.id);
    const me = guild.members.me;

    if (keys.some(key => ACTIONS.includes(key))) {
        if (keys.length > 1) return { ok: false, error: 'Send that action on its own.' };
        if ('dismissBanProblems' in body) {
            if (body.dismissBanProblems !== true) return { ok: false, error: 'Nothing to change.' };
            banProblems.clearProblems(guild.id);
            return { ok: true, changes: ['failed bans dismissed'] };
        }
        // Repost the warning, for example after appeals were turned on or the bot got the permissions it lacked.
        const channel = typeof body.repostWarning === 'string' ? guild.channels.cache.get(body.repostWarning) : null;
        if (!channel || !traps.includes(channel.id)) return { ok: false, error: 'Choose one of the trap channels.' };
        if (!canPostWarning(channel, me)) {
            return { ok: false, error: `VoidSentry needs the View Channel, Send Messages, Embed Links and Attach Files permissions in #${channel.name}.` };
        }
        try {
            await postWarning(channel);
        } catch (error) {
            logger.warn(`Could not repost the trap warning in ${channel.id}: ${error?.message || error}`);
            return { ok: false, error: `The warning could not be posted in #${channel.name}. Try again in a minute.` };
        }
        const detail = `trap warning posted again in #${channel.name} (${channel.id})`;
        await db.addAudit({ guildId: guild.id, userId, detail }).catch(error => logger.error('Could not write the audit log entry.', error));
        return { ok: true, changes: [detail] };
    }

    const textChannel = id => {
        const channel = typeof id === 'string' && SNOWFLAKE.test(id) ? guild.channels.cache.get(id) : null;
        return channel && TEXT_CHANNEL_TYPES.includes(channel.type) ? channel : null;
    };
    const canPost = channel =>
        Boolean(channel.permissionsFor?.(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]));
    const warnings = [];

    /** Steps to run once everything has been validated. */
    const steps = [];
    const fail = error => ({ ok: false, error });

    // The channel that will be the log channel once this request is applied.
    let effectiveLog = config.logChannelId;

    if ('logChannelId' in body) {
        if (body.logChannelId === null) {
            effectiveLog = null;
            steps.push({ detail: 'log channel reset to the default', run: () => guildSettings.setLogChannel(guild.id, null) });
        } else {
            const channel = textChannel(body.logChannelId);
            if (!channel) return fail('Choose a text channel of this server for the log.');
            if (traps.includes(channel.id) || body.addTrapChannel === channel.id) return fail('A trap channel cannot also be the log channel.');
            if (!canPost(channel)) return fail('VoidSentry cannot see or write in that channel. Give it access first.');
            effectiveLog = channel.id;
            steps.push({ detail: `log channel set to #${channel.name} (${channel.id})`, run: () => guildSettings.setLogChannel(guild.id, channel.id) });
        }
    }

    if ('banReason' in body) {
        if (body.banReason !== null && typeof body.banReason !== 'string') return fail('The ban reason must be text.');
        const reason = body.banReason?.trim() || null;
        if (reason && reason.length > MAX_REASON_LENGTH) return fail(`The ban reason can be at most ${MAX_REASON_LENGTH} characters.`);
        steps.push({ detail: reason ? 'ban reason changed' : 'ban reason reset to the default', run: () => guildSettings.setBanReason(guild.id, reason) });
    }

    if ('deleteMessageSeconds' in body) {
        const seconds = body.deleteMessageSeconds;
        if (seconds !== null && (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_PURGE_SECONDS)) {
            return fail(`Message deletion must be between 0 and ${MAX_PURGE_SECONDS} seconds.`);
        }
        steps.push({
            detail: seconds === null ? 'message deletion reset to the default' : `message deletion on ban set to ${seconds} seconds`,
            run: () => guildSettings.setDeleteMessageSeconds(guild.id, seconds),
        });
    }

    if ('dryRun' in body) {
        if (typeof body.dryRun !== 'boolean') return fail('Dry-run must be on or off.');
        steps.push({ detail: `dry-run ${body.dryRun ? 'turned on' : 'turned off'}`, run: () => guildSettings.setDryRun(guild.id, body.dryRun) });
    }

    if ('addTrapChannel' in body) {
        const channel = textChannel(body.addTrapChannel);
        if (!channel) return fail('Choose a text channel of this server for the trap.');
        if (traps.includes(channel.id)) return fail('That channel is already a trap channel.');
        if (traps.length >= MAX_TRAP_CHANNELS) return fail(`A server can have at most ${MAX_TRAP_CHANNELS} trap channels.`);
        if (effectiveLog === channel.id) return fail('The log channel cannot also be a trap channel.');
        if (!canPost(channel)) return fail('VoidSentry cannot see or write in that channel. Give it access first.');
        steps.push({
            detail: `trap channel added: #${channel.name} (${channel.id})`,
            run: async () => {
                await guildSettings.addTrapChannel(guild.id, channel.id);
                // The channel is a trap from now on; the warning is a courtesy and must not undo that.
                if (!canPostWarning(channel, me)) {
                    warnings.push(`The warning message was not posted in #${channel.name}: VoidSentry needs the Embed Links and Attach Files permissions there.`);
                    return;
                }
                await postWarning(channel).catch(error => {
                    logger.warn(`Could not post the trap warning in ${channel.id}: ${error?.message || error}`);
                    warnings.push(`The trap is active, but the warning message could not be posted in #${channel.name}.`);
                });
            },
        });
    }

    if ('removeTrapChannel' in body) {
        const id = body.removeTrapChannel;
        if (typeof id !== 'string' || !traps.includes(id)) return fail('That channel is not a trap channel.');
        steps.push({ detail: `trap channel removed: ${guild.channels.cache.get(id)?.name ? '#' + guild.channels.cache.get(id).name + ' ' : ''}(${id})`, run: () => guildSettings.removeTrapChannel(id) });
    }

    if ('addExemptRole' in body) {
        const id = body.addExemptRole;
        const role = typeof id === 'string' && SNOWFLAKE.test(id) ? guild.roles.cache.get(id) : null;
        if (!role || role.id === guild.id) return fail('Choose a role of this server.');
        if (config.exemptRoleIds.includes(role.id)) return fail('That role is already exempt.');
        if (config.exemptRoleIds.length >= MAX_EXEMPT_ROLES) return fail(`A server can have at most ${MAX_EXEMPT_ROLES} exempt roles.`);
        steps.push({ detail: `exempt role added: ${role.name} (${role.id})`, run: () => guildSettings.addExemptRole(guild.id, role.id) });
    }

    if ('removeExemptRole' in body) {
        const id = body.removeExemptRole;
        if (typeof id !== 'string' || !config.exemptRoleIds.includes(id)) return fail('That role is not exempt.');
        steps.push({ detail: `exempt role removed: ${guild.roles.cache.get(id)?.name ?? 'deleted role'} (${id})`, run: () => guildSettings.removeExemptRole(guild.id, id) });
    }

    if ('appealsEnabled' in body) {
        if (typeof body.appealsEnabled !== 'boolean') return fail('Appeals must be on or off.');
        steps.push({ detail: `appeals ${body.appealsEnabled ? 'turned on' : 'turned off'}`, run: () => guildSettings.setAppealsEnabled(guild.id, body.appealsEnabled) });
    }

    if ('appealCooldownDays' in body) {
        const days = body.appealCooldownDays;
        if (days !== null && (!Number.isInteger(days) || days < 0 || days > MAX_APPEAL_COOLDOWN_DAYS)) {
            return fail(`The wait after a denied appeal must be between 0 and ${MAX_APPEAL_COOLDOWN_DAYS} days.`);
        }
        steps.push({
            detail: days === null ? 'appeal wait reset to the default' : `appeal wait after a denial set to ${days} days`,
            run: () => guildSettings.setAppealCooldownDays(guild.id, days),
        });
    }

    if ('unblockAppellant' in body) {
        const id = body.unblockAppellant;
        if (typeof id !== 'string' || !SNOWFLAKE.test(id) || !await db.isAppealBlocked(guild.id, id)) return fail('That user is not blocked from appealing.');
        steps.push({ detail: `user ${id} may appeal again`, run: () => db.removeAppealBlock(guild.id, id) });
    }

    if ('ownerAlerts' in body) {
        if (typeof body.ownerAlerts !== 'boolean') return fail('Owner messages must be on or off.');
        steps.push({ detail: `owner messages about ban problems ${body.ownerAlerts ? 'turned on' : 'turned off'}`, run: () => guildSettings.setOwnerAlerts(guild.id, body.ownerAlerts) });
    }

    if ('readOnlyAccess' in body) {
        if (typeof body.readOnlyAccess !== 'boolean') return fail('Read-only access must be on or off.');
        steps.push({ detail: `read-only dashboard access for Manage Server ${body.readOnlyAccess ? 'turned on' : 'turned off'}`, run: () => guildSettings.setReadOnlyAccess(guild.id, body.readOnlyAccess) });
    }

    if ('appealInstructions' in body) {
        if (body.appealInstructions !== null && typeof body.appealInstructions !== 'string') return fail('The instructions must be text.');
        const text = body.appealInstructions?.trim() || null;
        if (text && text.length > MAX_REASON_LENGTH) return fail(`The instructions can be at most ${MAX_REASON_LENGTH} characters.`);
        steps.push({ detail: text ? 'appeal instructions changed' : 'appeal instructions removed', run: () => guildSettings.setAppealInstructions(guild.id, text) });
    }

    if ('appealPingRoleId' in body) {
        const id = body.appealPingRoleId;
        const role = typeof id === 'string' && SNOWFLAKE.test(id) ? guild.roles.cache.get(id) : null;
        if (id !== null && (!role || role.id === guild.id)) return fail('Choose a role of this server.');
        if (role && !role.mentionable && !me?.permissions?.has(PermissionFlagsBits.MentionEveryone)) {
            warnings.push(`@${role.name} cannot be pinged yet: allow anyone to mention the role, or give VoidSentry the Mention Everyone permission.`);
        }
        steps.push({
            detail: role ? `appeal ping role set to ${role.name} (${role.id})` : 'appeal ping role removed',
            run: () => guildSettings.setAppealPingRole(guild.id, role?.id ?? null),
        });
    }

    if ('appealExpireDays' in body) {
        const days = body.appealExpireDays;
        if (days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_APPEAL_COOLDOWN_DAYS)) {
            return fail(`Unanswered appeals can close after 1 to ${MAX_APPEAL_COOLDOWN_DAYS} days.`);
        }
        steps.push({
            detail: days === null ? 'unanswered appeals stay open' : `unanswered appeals close after ${days} days`,
            run: () => guildSettings.setAppealExpireDays(guild.id, days),
        });
    }

    const changes = [];
    for (const step of steps) {
        await step.run();
        changes.push(step.detail);
        // A missing audit entry must not hide that the change happened.
        await db.addAudit({ guildId: guild.id, userId, detail: step.detail })
            .catch(error => logger.error('Could not write the audit log entry.', error));
    }
    logger.info(`Dashboard: ${userId} changed settings of ${guild.name} (${guild.id}): ${changes.join('; ')}`);
    return warnings.length ? { ok: true, changes, warnings } : { ok: true, changes };
}

module.exports = { applySettings, canPostWarning, listChannelOptions, listRoleOptions, MAX_REASON_LENGTH, MAX_PURGE_SECONDS };
