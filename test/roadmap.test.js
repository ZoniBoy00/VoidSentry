const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  DISCORD_TOKEN: 'test-token',
  CLIENT_ID: '12345678901234567',
  OWNER_ID: '12345678901234568',
  BAN_CHANNEL_IDS: '',
  DB_HOST: '127.0.0.1',
  DB_PORT: '3306',
  DB_USER: 'voidsentry_test',
  DB_PASSWORD: 'mocked',
  DB_NAME: 'voidsentry_test',
  NODE_ENV: 'production',
});

const db = require('../src/utils/db');
const guildSettings = require('../src/utils/guildSettings');
const { closeStaleAppeals } = require('../src/utils/appeals');
const { alertGuildOwner, resetOwnerAlerts } = require('../src/utils/ownerAlerts');
const { leaveIfBlocked } = require('../src/events/guildCreate');

const GUILD = '22222222222222222';

test('a blocked server is left as soon as the bot is added, others are not', async () => {
  db.getGuildBlocks = async () => [{ guild_id: GUILD }];
  let left = 0;
  const guild = id => ({ id, name: 'x', leave: async () => { left += 1; } });
  assert.equal(await leaveIfBlocked(guild(GUILD)), true);
  assert.equal(await leaveIfBlocked(guild('33333333333333333')), false);
  assert.equal(left, 1);
  db.getGuildBlocks = async () => { throw new Error('database down'); };
  assert.equal(await leaveIfBlocked(guild(GUILD)), false);
});

test('unanswered appeals close only where the server set a time', async () => {
  const decisions = [];
  db.getStaleAppeals = async () => [{ id: 5, user_id: '44444444444444444' }];
  db.decideAppeal = async (id, decision) => { decisions.push([id, decision.status, decision.decidedBy]); return true; };
  db.addAudit = async () => {};
  let days = null;
  guildSettings.getGuildConfig = () => ({ appealExpireDays: days });
  const client = {
    user: { id: '12345678901234567' },
    users: { fetch: async () => { throw new Error('Unknown User'); } },
    guilds: { cache: new Map([[GUILD, { id: GUILD, name: 'Server' }]]) },
  };

  assert.equal(await closeStaleAppeals(client), 0);
  days = 14;
  assert.equal(await closeStaleAppeals(client), 1);
  assert.deepEqual(decisions, [[5, 'closed', null]]);
});

test('owner messages about ban problems can be turned off; appeal notices still arrive', async () => {
  guildSettings.getGuildConfig = () => ({ ownerAlerts: false });
  resetOwnerAlerts();
  let sent = 0;
  const guild = { id: GUILD, name: 'Server', fetchOwner: async () => ({ send: async () => { sent += 1; } }) };
  assert.equal(await alertGuildOwner(guild, 'hierarchy'), false);
  assert.equal(await alertGuildOwner(guild, 'appeal'), true);
  assert.equal(sent, 1);
});
