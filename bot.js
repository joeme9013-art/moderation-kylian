require('dotenv').config();
const {
  Client, GatewayIntentBits, PermissionsBitField, EmbedBuilder, SlashCommandBuilder, REST, Routes,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, AttachmentBuilder,
  StringSelectMenuBuilder, RoleSelectMenuBuilder, ChannelSelectMenuBuilder, UserSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, ChannelType,
} = require('discord.js');
const fs = require('fs');

// GuildMessages + MessageContent are needed for FlagsDex: catching a
// spawned flag works by typing its name in the spawn channel, same as
// real Ballsdex. MessageContent is a privileged intent — turn it on in
// the Discord Developer Portal under your bot's Bot tab ("Message
// Content Intent"), or catching will silently never trigger.
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });

// Without these, one unexpected error anywhere outside a try/catch (a bad
// network blip, a Discord API hiccup) can silently kill the whole Node
// process — which looks exactly like "the bot stops and goes offline" even
// though Render still reports the service as live. Logging and surviving
// is much better than a silent death with no log trail.
process.on('unhandledRejection', (err) => console.error('Unhandled promise rejection:', err));
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));

// Render (and most free host tiers) expect a web service to bind to a port
// and answer HTTP requests — otherwise it's treated as a failed deploy and
// gets restarted in a loop. This bot doesn't need to serve anything, so
// this is just a tiny "I'm alive" endpoint to satisfy that check. It also
// means Render can ping this URL on a schedule (e.g. with a free uptime
// monitor like UptimeRobot) to stop the free tier spinning the service
// down after 15 minutes of no traffic.
require('http').createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Bot is running.');
}).listen(process.env.PORT || 3000, () => {
  console.log(`HTTP keep-alive server listening on port ${process.env.PORT || 3000}`);
});

const DATA_FILE = process.env.RAILWAY_VOLUME_MOUNT_PATH
  ? `${process.env.RAILWAY_VOLUME_MOUNT_PATH}/data.json`
  : './data.json';

// ============================================================
// SEPARATE DATA PER SERVER — every Discord server gets its own completely
// independent FlagsDex setup (spawn config, collections, blacklist,
// friends/blocks, trade history, rarity overrides, achievements, events,
// luck boosts, custom flags). Nothing leaks between servers.
//
// The rest of the code just reads `data.flagConfig`, `data.flagCollections`,
// ... — those are accessors that resolve to the server the current command
// is running in (AsyncLocalStorage keeps that straight even across
// multi-second awaits, with many servers active at once). Real storage
// lives in data.guilds[guildId]. Outside a server (DMs, startup, tests) a
// '__global__' store is used.
// ============================================================
const { AsyncLocalStorage } = require('async_hooks');
const guildContext = new AsyncLocalStorage();
const GUILD_KEYS = [
  'flagConfig', 'flagCollections', 'flagBlacklist', 'flagFriends', 'flagBlocked', 'flagTradeHistory', 'flagRarity', 'flagPrivate', 'flagAchievements', 'flagGivenCount',
  'flagEvents', 'flagActiveEvent', 'flagEventHistory', 'flagLuck', 'flagCustom',
];
function newGuildStore() {
  return {
    // FlagsDex (Ballsdex-style collect/catch/trade game, reskinned to country flags)
    flagConfig: { channelId: null, enabled: false, minMinutes: 10, maxMinutes: 15, tips: true, lockdown: false },
    flagCollections: {}, // userId -> [{ id, code, name, special, caughtAt, favorite }]
    flagBlacklist: {}, // userId -> { reason, by, at }
    flagFriends: {}, // userId -> [userId,...]
    flagBlocked: {}, // userId -> [userId,...]
    flagTradeHistory: {}, // userId -> [{ withUserId, gave: [code,...], got: [code,...], at }] (capped)
    flagRarity: {}, // countryCode -> spawn weight override (default 10)
    flagPrivate: {}, // userId -> true if they've hidden their collection from others
    flagAchievements: {}, // userId -> [achievementId,...] unlocked
    flagGivenCount: {}, // userId -> how many flags they've given away for free (for the Generous achievement)
    flagEvents: {}, // name -> { names: [countryName,...], chance } — reusable event templates admins build once and start again later
    flagActiveEvent: null, // { name, until, startedAt } or null — `until: null` means indefinite (runs until manually stopped)
    flagEventHistory: [], // [{ name, startedAt, endedAt }] — past runs of an event, most recent first (capped), so a finished event is easy to find and start again
    flagLuck: null, // { multiplier: 2|4|8, until, startedAt } or null — `until: null` means indefinite, same convention as flagActiveEvent
    flagCustom: {}, // code ('custom:<name>') -> { name, code, imageUrl, addedBy, at } — admin-made flags local to this server, behave like historical ones (admin spawn/give only)
  };
}
function currentGuildId() { return guildContext.getStore()?.guildId || '__global__'; }
function installGuildAccessors(obj) {
  obj.guilds ??= {};
  const store = () => (obj.guilds[currentGuildId()] ??= newGuildStore());
  for (const key of GUILD_KEYS) {
    Object.defineProperty(obj, key, { get: () => store()[key], set: (v) => { store()[key] = v; }, enumerable: false, configurable: true });
  }
  return obj;
}
function loadData() {
  // Always start from one fully-defaulted shape and merge whatever was
  // actually on disk on top of it, so no field is ever missing regardless
  // of whether the file existed yet (a brand-new deploy — which is EVERY
  // Render free-tier redeploy until the Upstash backup catches up, or the
  // very first deploy ever — otherwise starts from a bare object with
  // missing keys, which throws the first time any of them is touched).
  const raw = fs.existsSync(DATA_FILE) ? JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) : {};
  const p = { guilds: raw.guilds || {} };
  // Every server store always has the full default shape (no missing keys).
  for (const gid of Object.keys(p.guilds)) p.guilds[gid] = { ...newGuildStore(), ...p.guilds[gid] };
  return installGuildAccessors(p);
}
// ------------------------------------------------------------
// Optional cloud backup (Upstash Redis free tier). Render's free
// Web Service tier wipes the local disk on every redeploy/restart,
// so without this, all progress is lost each time the bot updates.
// If UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN env vars are
// set, every saveData() also pushes a copy to Upstash, and on boot
// the bot pulls the latest copy down before loading. If those env
// vars aren't set, the bot just behaves as before (local file only).
// ------------------------------------------------------------
// Tolerate common copy/paste slips in the Render environment variables:
// surrounding spaces/quotes, a trailing slash, a missing https://.
const cleanEnv = (v) => (v || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
let UPSTASH_URL = cleanEnv(process.env.UPSTASH_REDIS_REST_URL).replace(/\/+$/, '');
if (UPSTASH_URL && !/^https?:\/\//i.test(UPSTASH_URL)) UPSTASH_URL = 'https://' + UPSTASH_URL;
const UPSTASH_TOKEN = cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN);
const REMOTE_KEY = 'football-bot-data';

async function pullRemoteData() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  try {
    const res = await fetch(`${UPSTASH_URL}/get/${REMOTE_KEY}`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.error) {
      console.error(`CLOUD LOAD FAILED: Upstash replied ${res.status} ${json?.error || ''} — check UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN on Render.`);
    } else if (json && json.result) {
      fs.writeFileSync(DATA_FILE, json.result);
      console.log('Restored saved data from cloud storage.');
    } else {
      console.log('No saved data in cloud storage yet — starting fresh.');
    }
  } catch (err) {
    console.error('Could not reach cloud storage, falling back to local file:', err);
  }
}

// Cloud saves are batched: saveData() runs very often (every goal, every
// match), which would burn through Upstash's free command limit and slow the
// bot down, so changes are pushed at most once every few seconds — and once
// more right away when Render stops/redeploys the bot (SIGTERM).
let remoteDirty = false, remoteTimer = null, remoteLatest = null, remoteLoggedOk = false;
async function pushRemoteNow() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN || !remoteDirty || !remoteLatest) return;
  remoteDirty = false;
  const body = JSON.stringify(remoteLatest);
  try {
    const res = await fetch(`${UPSTASH_URL}/set/${REMOTE_KEY}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'text/plain' },
      body,
    });
    if (!res.ok) {
      remoteDirty = true;
      console.error(`CLOUD SAVE FAILED: Upstash replied ${res.status} ${await res.text().catch(() => '')} (data size ${(body.length / 1024).toFixed(0)} KB)`);
    } else if (!remoteLoggedOk) {
      remoteLoggedOk = true;
      console.log(`Cloud save OK — wrote ${(body.length / 1024).toFixed(1)} KB to Upstash.`);
    }
    if (res.ok && body.length > 900 * 1024) {
      console.warn(`Cloud save OK but the data is ${(body.length / 1024).toFixed(0)} KB — close to Upstash's 1 MB request limit.`);
    }
  } catch (err) {
    remoteDirty = true;
    console.error('Could not save data to cloud storage:', err);
  }
}
function pushRemoteData(dataObj) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  remoteLatest = dataObj; remoteDirty = true;
  if (!remoteTimer) remoteTimer = setTimeout(() => { remoteTimer = null; pushRemoteNow(); }, 5000);
}
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    console.log(`${sig} received — saving data before shutdown...`);
    try { if (remoteLatest) { remoteDirty = true; await Promise.race([pushRemoteNow(), new Promise((r) => setTimeout(r, 6000))]); } } catch {}
    process.exit(0);
  });
}
console.log(UPSTASH_URL && UPSTASH_TOKEN
  ? 'Cloud save: ON (Upstash) — data survives Render redeploys.'
  : 'Cloud save: OFF — set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN or data is lost on every redeploy/restart!');

function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  pushRemoteData(data);
}
let data = loadData();


function cdnFlag(code) { return `https://flagcdn.com/w320/${code}.png`; }
function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ============================================================
// COUNTRIES (every UN member + Vatican + Palestine + home nations)
// ============================================================
const COUNTRIES = [
  { name: 'Algeria', code: 'dz' }, { name: 'Angola', code: 'ao' }, { name: 'Benin', code: 'bj' },
  { name: 'Botswana', code: 'bw' }, { name: 'Burkina Faso', code: 'bf' }, { name: 'Burundi', code: 'bi' },
  { name: 'Cabo Verde', code: 'cv' }, { name: 'Cameroon', code: 'cm' }, { name: 'Central African Republic', code: 'cf' },
  { name: 'Chad', code: 'td' }, { name: 'Comoros', code: 'km' }, { name: 'Congo', code: 'cg' },
  { name: 'DR Congo', code: 'cd' }, { name: 'Djibouti', code: 'dj' }, { name: 'Egypt', code: 'eg' },
  { name: 'Equatorial Guinea', code: 'gq' }, { name: 'Eritrea', code: 'er' }, { name: 'Eswatini', code: 'sz' },
  { name: 'Ethiopia', code: 'et' }, { name: 'Gabon', code: 'ga' }, { name: 'Gambia', code: 'gm' },
  { name: 'Ghana', code: 'gh' }, { name: 'Guinea', code: 'gn' }, { name: 'Guinea-Bissau', code: 'gw' },
  { name: 'Ivory Coast', code: 'ci' }, { name: 'Kenya', code: 'ke' }, { name: 'Lesotho', code: 'ls' },
  { name: 'Liberia', code: 'lr' }, { name: 'Libya', code: 'ly' }, { name: 'Madagascar', code: 'mg' },
  { name: 'Malawi', code: 'mw' }, { name: 'Mali', code: 'ml' }, { name: 'Mauritania', code: 'mr' },
  { name: 'Mauritius', code: 'mu' }, { name: 'Morocco', code: 'ma' }, { name: 'Mozambique', code: 'mz' },
  { name: 'Namibia', code: 'na' }, { name: 'Niger', code: 'ne' }, { name: 'Nigeria', code: 'ng' },
  { name: 'Rwanda', code: 'rw' }, { name: 'Sao Tome and Principe', code: 'st' }, { name: 'Senegal', code: 'sn' },
  { name: 'Seychelles', code: 'sc' }, { name: 'Sierra Leone', code: 'sl' }, { name: 'Somalia', code: 'so' },
  { name: 'South Africa', code: 'za' }, { name: 'South Sudan', code: 'ss' }, { name: 'Sudan', code: 'sd' },
  { name: 'Tanzania', code: 'tz' }, { name: 'Togo', code: 'tg' }, { name: 'Tunisia', code: 'tn' },
  { name: 'Uganda', code: 'ug' }, { name: 'Zambia', code: 'zm' }, { name: 'Zimbabwe', code: 'zw' },
  { name: 'Antigua and Barbuda', code: 'ag' }, { name: 'Argentina', code: 'ar' }, { name: 'Bahamas', code: 'bs' },
  { name: 'Barbados', code: 'bb' }, { name: 'Belize', code: 'bz' }, { name: 'Bolivia', code: 'bo' },
  { name: 'Brazil', code: 'br' }, { name: 'Canada', code: 'ca' }, { name: 'Chile', code: 'cl' },
  { name: 'Colombia', code: 'co' }, { name: 'Costa Rica', code: 'cr' }, { name: 'Cuba', code: 'cu' },
  { name: 'Dominica', code: 'dm' }, { name: 'Dominican Republic', code: 'do' }, { name: 'Ecuador', code: 'ec' },
  { name: 'El Salvador', code: 'sv' }, { name: 'Grenada', code: 'gd' }, { name: 'Guatemala', code: 'gt' },
  { name: 'Guyana', code: 'gy' }, { name: 'Haiti', code: 'ht' }, { name: 'Honduras', code: 'hn' },
  { name: 'Jamaica', code: 'jm' }, { name: 'Mexico', code: 'mx' }, { name: 'Nicaragua', code: 'ni' },
  { name: 'Panama', code: 'pa' }, { name: 'Paraguay', code: 'py' }, { name: 'Peru', code: 'pe' },
  { name: 'Saint Kitts and Nevis', code: 'kn' }, { name: 'Saint Lucia', code: 'lc' },
  { name: 'Saint Vincent and the Grenadines', code: 'vc' }, { name: 'Suriname', code: 'sr' },
  { name: 'Trinidad and Tobago', code: 'tt' }, { name: 'USA', code: 'us' }, { name: 'Uruguay', code: 'uy' },
  { name: 'Venezuela', code: 've' },
  { name: 'Afghanistan', code: 'af' }, { name: 'Bahrain', code: 'bh' }, { name: 'Bangladesh', code: 'bd' },
  { name: 'Bhutan', code: 'bt' }, { name: 'Brunei', code: 'bn' }, { name: 'Cambodia', code: 'kh' },
  { name: 'China', code: 'cn' }, { name: 'Georgia', code: 'ge' }, { name: 'India', code: 'in' },
  { name: 'Indonesia', code: 'id' }, { name: 'Iran', code: 'ir' }, { name: 'Iraq', code: 'iq' },
  { name: 'Israel', code: 'il' }, { name: 'Japan', code: 'jp' }, { name: 'Jordan', code: 'jo' },
  { name: 'Kazakhstan', code: 'kz' }, { name: 'Kuwait', code: 'kw' }, { name: 'Kyrgyzstan', code: 'kg' },
  { name: 'Laos', code: 'la' }, { name: 'Lebanon', code: 'lb' }, { name: 'Malaysia', code: 'my' },
  { name: 'Maldives', code: 'mv' }, { name: 'Mongolia', code: 'mn' }, { name: 'Myanmar', code: 'mm' },
  { name: 'Nepal', code: 'np' }, { name: 'North Korea', code: 'kp' }, { name: 'Oman', code: 'om' },
  { name: 'Pakistan', code: 'pk' }, { name: 'Philippines', code: 'ph' }, { name: 'Qatar', code: 'qa' },
  { name: 'Saudi Arabia', code: 'sa' }, { name: 'Singapore', code: 'sg' }, { name: 'South Korea', code: 'kr' },
  { name: 'Sri Lanka', code: 'lk' }, { name: 'Syria', code: 'sy' }, { name: 'Tajikistan', code: 'tj' },
  { name: 'Thailand', code: 'th' }, { name: 'Timor-Leste', code: 'tl' }, { name: 'Turkey', code: 'tr' },
  { name: 'Turkmenistan', code: 'tm' }, { name: 'United Arab Emirates', code: 'ae' }, { name: 'Uzbekistan', code: 'uz' },
  { name: 'Vietnam', code: 'vn' }, { name: 'Yemen', code: 'ye' }, { name: 'Palestine', code: 'ps' },
  { name: 'Albania', code: 'al' }, { name: 'Andorra', code: 'ad' }, { name: 'Austria', code: 'at' },
  { name: 'Belarus', code: 'by' }, { name: 'Belgium', code: 'be' }, { name: 'Bosnia and Herzegovina', code: 'ba' },
  { name: 'Bulgaria', code: 'bg' }, { name: 'Croatia', code: 'hr' }, { name: 'Cyprus', code: 'cy' },
  { name: 'Czechia', code: 'cz' }, { name: 'Denmark', code: 'dk' }, { name: 'Estonia', code: 'ee' },
  { name: 'Finland', code: 'fi' }, { name: 'France', code: 'fr' }, { name: 'Germany', code: 'de' },
  { name: 'Greece', code: 'gr' }, { name: 'Hungary', code: 'hu' }, { name: 'Iceland', code: 'is' },
  { name: 'Ireland', code: 'ie' }, { name: 'Italy', code: 'it' }, { name: 'Latvia', code: 'lv' },
  { name: 'Liechtenstein', code: 'li' }, { name: 'Lithuania', code: 'lt' }, { name: 'Luxembourg', code: 'lu' },
  { name: 'Malta', code: 'mt' }, { name: 'Moldova', code: 'md' }, { name: 'Monaco', code: 'mc' },
  { name: 'Montenegro', code: 'me' }, { name: 'Netherlands', code: 'nl' }, { name: 'North Macedonia', code: 'mk' },
  { name: 'Norway', code: 'no' }, { name: 'Poland', code: 'pl' }, { name: 'Portugal', code: 'pt' },
  { name: 'Romania', code: 'ro' }, { name: 'Russia', code: 'ru' }, { name: 'San Marino', code: 'sm' },
  { name: 'Serbia', code: 'rs' }, { name: 'Slovakia', code: 'sk' }, { name: 'Slovenia', code: 'si' },
  { name: 'Spain', code: 'es' }, { name: 'Sweden', code: 'se' }, { name: 'Switzerland', code: 'ch' },
  { name: 'Ukraine', code: 'ua' }, { name: 'United Kingdom', code: 'gb' }, { name: 'Vatican City', code: 'va' },
  { name: 'England', code: 'gb-eng' }, { name: 'Scotland', code: 'gb-sct' }, { name: 'Wales', code: 'gb-wls' },
  { name: 'Australia', code: 'au' }, { name: 'Fiji', code: 'fj' }, { name: 'Kiribati', code: 'ki' },
  { name: 'Marshall Islands', code: 'mh' }, { name: 'Micronesia', code: 'fm' }, { name: 'Nauru', code: 'nr' },
  { name: 'New Zealand', code: 'nz' }, { name: 'Palau', code: 'pw' }, { name: 'Papua New Guinea', code: 'pg' },
  { name: 'Samoa', code: 'ws' }, { name: 'Solomon Islands', code: 'sb' }, { name: 'Tonga', code: 'to' },
  { name: 'Tuvalu', code: 'tv' }, { name: 'Vanuatu', code: 'vu' },
];

let canvasLib = null;
try {
  canvasLib = require('@napi-rs/canvas');
  for (const f of ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf']) {
    try { if (fs.existsSync(f)) { canvasLib.GlobalFonts.registerFromPath(f, 'BracketFont'); break; } } catch {}
  }
} catch { canvasLib = null; }

const slashCommands = [
  new SlashCommandBuilder().setName('help').setDescription('List all commands.'),

  new SlashCommandBuilder().setName('flags').setDescription('Collect and manage the flags you\'ve caught.')
    .addSubcommand((s) => s.setName('list').setDescription('List flags you\'ve (or someone else\'s) caught.')
      .addUserOption((o) => o.setName('user').setDescription('Whose collection to view').setRequired(false)))
    .addSubcommand((s) => s.setName('info').setDescription('View details of one flag you\'ve caught.')
      .addStringOption((o) => o.setName('flag').setDescription('Which flag').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('last').setDescription('Show the last flag you (or someone else) caught.')
      .addUserOption((o) => o.setName('user').setDescription('Whose last catch to show').setRequired(false)))
    .addSubcommand((s) => s.setName('favorite').setDescription('Toggle favorite on one of your flags.')
      .addStringOption((o) => o.setName('flag').setDescription('Which flag').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('give').setDescription('Give one of your flags to someone, for free.')
      .addUserOption((o) => o.setName('user').setDescription('Who to give it to').setRequired(true))
      .addStringOption((o) => o.setName('flag').setDescription('Which flag').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('count').setDescription('Count how many flags you have.')
      .addStringOption((o) => o.setName('country').setDescription('Only count this country').setRequired(false).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('duplicates').setDescription('List countries you have more than one of.'))
    .addSubcommand((s) => s.setName('compare').setDescription('Compare your collection with someone else\'s.')
      .addUserOption((o) => o.setName('user').setDescription('Who to compare with').setRequired(true)))
    .addSubcommand((s) => s.setName('collection').setDescription('Show your (or someone else\'s) completion progress.')
      .addUserOption((o) => o.setName('user').setDescription('Whose progress to show').setRequired(false)))
    .addSubcommand((s) => s.setName('redeem').setDescription('Use duplicates of one flag to redeem a rarer one — maybe even an event flag.')
      .addStringOption((o) => o.setName('flag').setDescription('One of the duplicates to use (its country decides what you can reach)').setRequired(true).setAutocomplete(true))
      .addIntegerOption((o) => o.setName('count').setDescription('How many copies of that country to use (default 5)').setRequired(false).setMinValue(2).setMaxValue(20))),

  new SlashCommandBuilder().setName('trade').setDescription('Trade caught flags with another player.')
    .addSubcommand((s) => s.setName('start').setDescription('Start a trade with someone.')
      .addUserOption((o) => o.setName('user').setDescription('Who to trade with').setRequired(true)))
    .addSubcommand((s) => s.setName('add').setDescription('Add one of your flags to the current trade.')
      .addStringOption((o) => o.setName('flag').setDescription('Which flag').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('remove').setDescription('Remove one of your flags from the current trade.')
      .addStringOption((o) => o.setName('flag').setDescription('Which flag').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('cancel').setDescription('Cancel the trade you\'re currently in.'))
    .addSubcommand((s) => s.setName('history').setDescription('Show your past completed trades.')
      .addUserOption((o) => o.setName('user').setDescription('Only trades with this person').setRequired(false))),

  new SlashCommandBuilder().setName('collector').setDescription('Your FlagsDex profile: settings, friends and blocks.')
    .addSubcommand((s) => s.setName('settings').setDescription('Change whether others can view your collection.')
      .addBooleanOption((o) => o.setName('public').setDescription('Can anyone view your collection?').setRequired(true)))
    .addSubcommand((s) => s.setName('info').setDescription('Show your own FlagsDex stats.'))
    .addSubcommandGroup((g) => g.setName('friend').setDescription('Manage your FlagsDex friends list.')
      .addSubcommand((s) => s.setName('add').setDescription('Add someone as a friend.').addUserOption((o) => o.setName('user').setDescription('Who to add').setRequired(true)))
      .addSubcommand((s) => s.setName('remove').setDescription('Remove someone from your friends.').addUserOption((o) => o.setName('user').setDescription('Who to remove').setRequired(true)))
      .addSubcommand((s) => s.setName('list').setDescription('List your friends.')))
    .addSubcommandGroup((g) => g.setName('block').setDescription('Block people from giving/trading with you.')
      .addSubcommand((s) => s.setName('add').setDescription('Block someone.').addUserOption((o) => o.setName('user').setDescription('Who to block').setRequired(true)))
      .addSubcommand((s) => s.setName('remove').setDescription('Unblock someone.').addUserOption((o) => o.setName('user').setDescription('Who to unblock').setRequired(true)))
      .addSubcommand((s) => s.setName('list').setDescription('List who you\'ve blocked.'))),

  new SlashCommandBuilder().setName('flagsconfig').setDescription('Admins: configure FlagsDex for this server.')
    .addSubcommand((s) => s.setName('channel').setDescription('Set the channel flags spawn in.')
      .addChannelOption((o) => o.setName('channel').setDescription('The spawn channel').setRequired(true)))
    .addSubcommand((s) => s.setName('enabled').setDescription('Turn flag spawning on or off.')
      .addBooleanOption((o) => o.setName('on').setDescription('Enabled?').setRequired(true)))
    .addSubcommand((s) => s.setName('tips').setDescription('Turn the "type the name to catch it" hint on or off.')
      .addBooleanOption((o) => o.setName('on').setDescription('Show tips?').setRequired(true)))
    .addSubcommand((s) => s.setName('status').setDescription('Show the current FlagsDex configuration.')),

  new SlashCommandBuilder().setName('flagsadmin').setDescription('Admins: the full FlagsDex admin toolkit.')
    .addSubcommand((s) => s.setName('spawn').setDescription('Force a flag to spawn right now — any country, any historical flag.')
      .addStringOption((o) => o.setName('country').setDescription('Pick any country/historical flag, or leave blank for random').setRequired(false).setAutocomplete(true))
      .addStringOption((o) => o.setName('event').setDescription('Tag this spawn with one of your saved events (pulls from its pool/flavor)').setRequired(false).setAutocomplete(true))
      .addBooleanOption((o) => o.setName('special').setDescription('Force it to spawn as shiny?').setRequired(false))
      .addIntegerOption((o) => o.setName('amount').setDescription('Spawn-bomb: how many copies in a row (default 1)').setRequired(false).setMinValue(1).setMaxValue(20)))
    .addSubcommand((s) => s.setName('give').setDescription('Directly give someone a caught flag.')
      .addUserOption((o) => o.setName('user').setDescription('Who to give it to').setRequired(true))
      .addStringOption((o) => o.setName('country').setDescription('Which country').setRequired(true).setAutocomplete(true))
      .addBooleanOption((o) => o.setName('special').setDescription('Make it a shiny?').setRequired(false)))
    .addSubcommand((s) => s.setName('info').setDescription('View details of one of a user\'s caught flags.')
      .addUserOption((o) => o.setName('user').setDescription('Whose flag').setRequired(true))
      .addStringOption((o) => o.setName('flag').setDescription('Which flag').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('delete').setDescription('Delete one of a user\'s caught flags.')
      .addUserOption((o) => o.setName('user').setDescription('Whose flag').setRequired(true))
      .addStringOption((o) => o.setName('flag').setDescription('Which flag').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('transfer').setDescription('Force-move one of a user\'s flags to someone else.')
      .addUserOption((o) => o.setName('user').setDescription('Current owner').setRequired(true))
      .addStringOption((o) => o.setName('flag').setDescription('Which flag').setRequired(true).setAutocomplete(true))
      .addUserOption((o) => o.setName('to').setDescription('New owner').setRequired(true)))
    .addSubcommand((s) => s.setName('reset').setDescription('Wipe a user\'s whole flag collection.')
      .addUserOption((o) => o.setName('user').setDescription('Whose collection to wipe').setRequired(true)))
    .addSubcommand((s) => s.setName('count').setDescription('Count caught flags server-wide, with filters.')
      .addStringOption((o) => o.setName('country').setDescription('Only count this country').setRequired(false).setAutocomplete(true))
      .addBooleanOption((o) => o.setName('special').setDescription('Only count shiny ones').setRequired(false)))
    .addSubcommand((s) => s.setName('rarity').setDescription('Set how often a country spawns here.')
      .addStringOption((o) => o.setName('country').setDescription('Which country').setRequired(true).setAutocomplete(true))
      .addIntegerOption((o) => o.setName('weight').setDescription('Spawn weight (default 10, higher = more common)').setRequired(true).setMinValue(1).setMaxValue(1000)))
    .addSubcommand((s) => s.setName('cooldown').setDescription('Set how many minutes between spawns (default 10-15).')
      .addIntegerOption((o) => o.setName('min').setDescription('Minimum minutes').setRequired(true).setMinValue(1).setMaxValue(1440))
      .addIntegerOption((o) => o.setName('max').setDescription('Maximum minutes').setRequired(true).setMinValue(1).setMaxValue(1440)))
    .addSubcommand((s) => s.setName('lockdown').setDescription('Pause (or resume) all catching and trading here.')
      .addBooleanOption((o) => o.setName('on').setDescription('Locked down?').setRequired(true)))
    .addSubcommand((s) => s.setName('status').setDescription('Show server-wide FlagsDex stats.'))
    .addSubcommandGroup((g) => g.setName('blacklist').setDescription('Ban/unban users from playing FlagsDex here.')
      .addSubcommand((s) => s.setName('add').setDescription('Blacklist a user from FlagsDex.')
        .addUserOption((o) => o.setName('user').setDescription('Who to blacklist').setRequired(true))
        .addStringOption((o) => o.setName('reason').setDescription('Why').setRequired(false)))
      .addSubcommand((s) => s.setName('remove').setDescription('Un-blacklist a user.')
        .addUserOption((o) => o.setName('user').setDescription('Who to unblacklist').setRequired(true)))
      .addSubcommand((s) => s.setName('info').setDescription('Check if a user is blacklisted and why.')
        .addUserOption((o) => o.setName('user').setDescription('Who to check').setRequired(true))))
    .addSubcommandGroup((g) => g.setName('event').setDescription('Reusable spawn events — rare bonus flags for a limited time.')
      .addSubcommand((s) => s.setName('create').setDescription('Save a reusable event template.')
        .addStringOption((o) => o.setName('name').setDescription('Event name').setRequired(true).setMaxLength(40))
        .addStringOption((o) => o.setName('flags').setDescription('Comma-separated country/historical flag names — leave blank for "any flag"').setRequired(false).setMaxLength(500))
        .addIntegerOption((o) => o.setName('chance').setDescription('% chance each spawn pulls from it while active (default 15 = rare)').setRequired(false).setMinValue(1).setMaxValue(100))
        .addStringOption((o) => o.setName('flavor').setDescription('Custom flavor line, e.g. "It\'s a Christmassy Ball!"').setRequired(false).setMaxLength(150)))
      .addSubcommand((s) => s.setName('start').setDescription('Activate a saved event here, for as long as you want.')
        .addStringOption((o) => o.setName('name').setDescription('Event to start').setRequired(true).setAutocomplete(true))
        .addIntegerOption((o) => o.setName('minutes').setDescription('How long it stays active — leave blank to run indefinitely').setRequired(false).setMinValue(1)))
      .addSubcommand((s) => s.setName('stop').setDescription('End the event currently running here.'))
      .addSubcommand((s) => s.setName('list').setDescription('List saved event templates.'))
      .addSubcommand((s) => s.setName('history').setDescription('See past event runs, ready to start again.'))
      .addSubcommand((s) => s.setName('delete').setDescription('Delete a saved event template.')
        .addStringOption((o) => o.setName('name').setDescription('Event to delete').setRequired(true).setAutocomplete(true))))
    .addSubcommandGroup((g) => g.setName('luck').setDescription('Luck boosts — increase the odds of rarer flags spawning here.')
      .addSubcommand((s) => s.setName('set').setDescription('Turn on a Luck boost.')
        .addIntegerOption((o) => o.setName('multiplier').setDescription('How much rarer flags get boosted').setRequired(true).addChoices({ name: '2x', value: 2 }, { name: '4x', value: 4 }, { name: '8x', value: 8 }))
        .addIntegerOption((o) => o.setName('minutes').setDescription('How long it lasts — leave blank to run indefinitely').setRequired(false).setMinValue(1)))
      .addSubcommand((s) => s.setName('off').setDescription('Turn off the current Luck boost.'))
      .addSubcommand((s) => s.setName('status').setDescription('Show whether a Luck boost is active.')))
    .addSubcommandGroup((g) => g.setName('custom').setDescription('Make your own custom flags, local to this server.')
      .addSubcommand((s) => s.setName('create').setDescription('Create a custom flag with its own name and image.')
        .addStringOption((o) => o.setName('name').setDescription('What to call it').setRequired(true).setMaxLength(60))
        .addAttachmentOption((o) => o.setName('image').setDescription('Upload the flag image').setRequired(false))
        .addStringOption((o) => o.setName('image_url').setDescription('...or paste a direct image URL instead').setRequired(false).setMaxLength(500)))
      .addSubcommand((s) => s.setName('list').setDescription('List this server\'s custom flags.'))
      .addSubcommand((s) => s.setName('delete').setDescription('Delete a custom flag.')
        .addStringOption((o) => o.setName('name').setDescription('Custom flag to delete').setRequired(true).setAutocomplete(true)))),

  new SlashCommandBuilder().setName('flagsdex').setDescription('About FlagsDex, and achievements you can unlock.')
    .addSubcommand((s) => s.setName('about').setDescription('How FlagsDex works and what you can do.'))
    .addSubcommand((s) => s.setName('achievements').setDescription('View your (or someone else\'s) unlocked achievements.')
      .addUserOption((o) => o.setName('user').setDescription('Whose achievements to view').setRequired(false)))
    .addSubcommand((s) => s.setName('rarities').setDescription('See every rarity tier, from rarest to most common.'))
    .addSubcommand((s) => s.setName('ranking').setDescription('List every flag ranked rarest (1st) to most common.')
      .addIntegerOption((o) => o.setName('page').setDescription('Page number (25 per page)').setRequired(false).setMinValue(1))),
].map((c) => c.toJSON());

const rest = new REST({ version: '10' }).setToken(process.env.BOT_TOKEN);

// Commands are registered per-guild (instant to update, unlike global
// commands which can take up to an hour to propagate), once for every
// server the bot is currently in, and again automatically whenever it
// joins a new one — so the bot works the same way on any server, not just
// one hardcoded guild.
async function registerCommandsForGuild(guildId) {
  try {
    await rest.put(Routes.applicationGuildCommands(client.user.id, guildId), { body: slashCommands });
    console.log(`Registered ${slashCommands.length} slash commands in guild ${guildId}.`);
  } catch (err) {
    console.error(`Failed to register commands in guild ${guildId}:`, err);
  }
}
async function registerCommandsForAllGuilds() {
  const guildIds = [...client.guilds.cache.keys()];
  for (const guildId of guildIds) await registerCommandsForGuild(guildId);
}
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  await registerCommandsForAllGuilds();
});
client.on('guildCreate', async (guild) => { await registerCommandsForGuild(guild.id); });


// ============================================================
// FlagsDex — a Ballsdex-style collect/catch/trade game, reskinned to
// country flags instead of "countryballs". Modelled on the real
// Ballsdex-Team/BallsDex-DiscordBot package layout (balls/trade/players/
// config/admin), scaled down from its bot-global/multi-server owner
// tooling to per-server commands, since this bot already runs one
// self-contained economy per server:
//   balls      -> /flags   (list/info/last/favorite/give/count/duplicates/compare/collection)
//   trade      -> /trade   (start/add/remove/cancel/history)
//   players    -> /collector (settings/friend/block/info) — named to avoid
//                 clashing with this bot's existing football /player command
//   config     -> /flagsconfig (admin: channel/enabled/tips/status)
//   admin      -> /flagsadmin  (admin: spawn/give/info/delete/transfer/
//                 reset/count/rarity/cooldown/lockdown/blacklist/status)
// Uses the existing COUNTRIES list + cdnFlag() for artwork, and the
// existing @napi-rs/canvas (canvasLib) to pixelate the flag so it has to
// be guessed, same as real Ballsdex's "unseen" countryball art.
// ============================================================
const FLAG_NAME_ALIASES = {
  usa: 'USA', america: 'USA', 'united states': 'USA', 'united states of america': 'USA', us: 'USA',
  uk: 'United Kingdom', britain: 'United Kingdom', 'great britain': 'United Kingdom',
  uae: 'United Arab Emirates',
  'south korea': 'South Korea', korea: 'South Korea', 'republic of korea': 'South Korea',
  'north korea': 'North Korea', dprk: 'North Korea',
  'ivory coast': 'Ivory Coast', "cote d'ivoire": 'Ivory Coast',
  'czech republic': 'Czechia',
  drc: 'DR Congo', 'democratic republic of congo': 'DR Congo', 'congo-kinshasa': 'DR Congo', 'congo kinshasa': 'DR Congo',
  'congo-brazzaville': 'Congo', 'congo brazzaville': 'Congo', 'republic of congo': 'Congo',
  holland: 'Netherlands',
  vatican: 'Vatican City',
  burma: 'Myanmar',
  swaziland: 'Eswatini',
  'timor leste': 'Timor-Leste', 'east timor': 'Timor-Leste',
};
function normalizeGuess(s) {
  return String(s || '').toLowerCase().trim().replace(/^the\s+/, '').replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ');
}

// Historical/defunct-state flags — admin-only extras (force-spawn/give),
// never in the normal random rotation. Sourced from Wikimedia Commons via
// the stable Special:FilePath redirect, since flagcdn.com only hosts
// current ISO country codes. Picked to stay to politically-neutral
// historical geography (empires, dissolved unions, former kingdoms) —
// deliberately excludes anything that today reads as a hate symbol
// (e.g. Nazi Germany, the Confederacy), regardless of historical accuracy.
const HISTORICAL_FLAGS = [
  { name: 'Soviet Union', file: 'Flag of the Soviet Union.svg' },
  { name: 'East Germany', file: 'Flag of German Democratic Republic.svg' },
  { name: 'Czechoslovakia', file: 'Flag of Czechoslovakia.svg' },
  { name: 'Austria-Hungary', file: 'Flag of the Habsburg Monarchy.svg' },
  { name: 'Ottoman Empire', file: 'Flag of the Ottoman Empire (1844–1922).svg' },
  { name: 'Kingdom of Prussia', file: 'Flag of the Kingdom of Prussia (1803-1892).svg' },
  { name: 'Republic of China (1912)', file: 'Flag of China (1912–1928).svg' },
  { name: 'South Vietnam', file: 'Flag of South Vietnam.svg' },
  { name: 'South Yemen', file: 'Flag of South Yemen.svg' },
  { name: 'Union of South Africa', file: 'Flag of South Africa (1928–1994).svg' },
  { name: 'Yugoslavia', file: 'Flag of the Socialist Federal Republic of Yugoslavia.svg' },
  { name: 'Gran Colombia', file: 'Flag of Gran Colombia (1820).svg' },
  { name: 'United Arab Republic', file: 'Flag of the United Arab Republic (1958-1971).svg' },
  { name: 'Tibet', file: 'Flag of Tibet.svg' },
  { name: 'Papal States', file: 'Flag of the Papal States (1808-1870).svg' },
  { name: 'Russian Empire', file: 'Flag of Russian Empire for private use (1914–1917).svg' },
  { name: 'Qing Dynasty', file: 'Flag of China (1889–1912).svg' },
  { name: 'Dominion of Newfoundland', file: 'Dominion of Newfoundland Red Ensign.svg' },
  { name: 'Kingdom of the Two Sicilies', file: 'Flag of the Kingdom of the Two Sicilies (1848).svg' },
  { name: 'Congress Poland', file: 'Banner of the Kingdom of Poland.svg' },
  { name: 'Kingdom of Serbia', file: 'Flag of Serbia (1835–1882).svg' },
  { name: 'Kingdom of Montenegro', file: 'Flag of Montenegro (1860–1905).svg' },
  { name: 'Kingdom of Sikkim', file: 'Flag of Sikkim (1877-1914; 1962-1967).svg' },
].map((h) => ({ name: h.name, code: `hist:${h.name}`, file: h.file, historical: true }));

// Prismatic — a secret, higher-than-Mythic tier: 3 genuinely historical
// flags (not generic prism/rainbow imagery) that CAN spawn naturally
// (unlike the Mythic catalog above), just at an astronomically low rate
// (see PRISMATIC_SPAWN_CHANCE in pickRandomCountry). Real, freely-licensed
// Wikimedia Commons files, distinct from the HISTORICAL_FLAGS catalog above.
const PRISMATIC_FLAGS = [
  { name: 'Kingdom of Hawaii', file: 'Flag of Hawaii.svg' },
  { name: 'Byzantine Empire', file: 'Palaiologos dynasty flag.svg' },
  { name: 'Kingdom of Bohemia', file: 'Flag of Bohemia.svg' },
].map((h) => ({ name: h.name, code: `prism:${h.name}`, file: h.file, prismatic: true }));

function flagImageUrl(code) {
  if (typeof code === 'string' && (code.startsWith('hist:') || code.startsWith('prism:'))) {
    const h = (code.startsWith('hist:') ? HISTORICAL_FLAGS : PRISMATIC_FLAGS).find((x) => x.code === code);
    // ?width=320 asks MediaWiki's FilePath redirect for a rendered PNG at
    // that size (some of these source files are .svg, which neither
    // Discord's embed preview nor @napi-rs/canvas's loadImage can decode
    // directly).
    return h ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(h.file)}?width=320` : null;
  }
  if (typeof code === 'string' && code.startsWith('custom:')) {
    const c = data.flagCustom[code];
    return c ? c.imageUrl : null;
  }
  return cdnFlag(code);
}

function resolveCountryGuess(raw) {
  const norm = normalizeGuess(raw);
  if (!norm) return null;
  const aliasTarget = FLAG_NAME_ALIASES[norm];
  const targetNorm = aliasTarget ? normalizeGuess(aliasTarget) : norm;
  return [...COUNTRIES, ...HISTORICAL_FLAGS, ...PRISMATIC_FLAGS, ...Object.values(data.flagCustom)].find((c) => normalizeGuess(c.name) === targetNorm) || null;
}

// Runtime-only spawn state (per guild) — deliberately NOT persisted. This
// would otherwise change on every scheduler tick, and saveData() does a
// full synchronous JSON rewrite, so persisting it would mean a disk write
// every ~20s for every server. Losing a countdown or a live, not-yet-caught
// spawn on restart is a non-issue; losing a player's collection would not
// be, and that still goes through saveData() as normal.
// `pendingByMessage` holds EVERY uncaught spawn in the guild at once, keyed
// by its spawn message's id — not just the latest one. A spawn-bomb
// (`/flagsadmin spawn amount:5`) or an admin force-spawn landing on top of
// a natural spawn used to overwrite a single `pending` slot, so every
// message except the newest became uncatchable ("Too slow"/wrong-flag
// errors on Catch) even though it was still sitting there uncaught. Each
// message now tracks its own pending flag independently.
const flagRuntime = new Map();
function getFlagRuntime(guildId) {
  if (!flagRuntime.has(guildId)) flagRuntime.set(guildId, { pendingByMessage: new Map(), nextSpawnAt: 0, nextEasterEggAt: nextEasterEggDelayMs() + Date.now() });
  return flagRuntime.get(guildId);
}
// Easter eggs fire roughly every 2-4 hours per server — "spawn every idk 2
// hours or more" — independent of the normal natural-spawn timer.
function nextEasterEggDelayMs() {
  return (2 + Math.random() * 2) * 60 * 60 * 1000;
}
// Random delay in ms until the next spawn, per the server's configured
// minMinutes-maxMinutes window (default 10-15 minutes).
function nextSpawnDelayMs(cfg) {
  const min = Math.max(1, cfg.minMinutes ?? 10);
  const max = Math.max(min, cfg.maxMinutes ?? 15);
  return (min + Math.random() * (max - min)) * 60 * 1000;
}
// Active trade sessions — runtime-only, never persisted.
// Keyed by a stable pair key so either participant's commands find it.
const activeTrades = new Map();
function tradeKey(guildId, idA, idB) { return [guildId, ...[idA, idB].sort()].join(':'); }

// `until: null` means the event was started with no time limit and runs
// until an admin stops it by hand — as long as the admin wants.
function isEventLive(active) { return !!active && (active.until === null || active.until > Date.now()); }

// Tiny deterministic string hash (FNV-1a) — used everywhere below that
// needs the SAME "random" number for the same country code every time
// (default rarity bucket, base battle stats), so two servers that never
// touched `/flagsadmin rarity` still agree on who's rare, and a country's
// base stats don't reshuffle every time the bot restarts.
function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Rarity tiers, rarest (and most valuable/strongest) first. A country's
// spawn weight (set per-country via `/flagsadmin rarity`, default comes
// from `defaultWeightFor` below) decides its tier — lower weight means it
// spawns less often, is worth more, AND hits harder. Historical flags
// never spawn on their own (admin-only), so they always sit in their own
// tier, Mythic, above even Ultra Rare — the "other higher tier" above the
// normal ladder.
const RARITY_TIERS = [
  { name: 'Ultra Rare', emoji: '🟣', minWeight: 1, maxWeight: 2, value: 150, pct: 2, hp: [3000, 5000], atk: [3500, 5000] },
  { name: 'Legendary', emoji: '🟠', minWeight: 3, maxWeight: 5, value: 80, pct: 4, hp: [2000, 3000], atk: [2500, 3500] },
  { name: 'Super Rare', emoji: '🔴', minWeight: 6, maxWeight: 10, value: 40, pct: 7, hp: [1300, 2000], atk: [1700, 2500] },
  { name: 'Rare', emoji: '🔵', minWeight: 11, maxWeight: 18, value: 18, pct: 12, hp: [800, 1300], atk: [1000, 1700] },
  { name: 'Uncommon', emoji: '🟢', minWeight: 19, maxWeight: 30, value: 7, pct: 25, hp: [400, 800], atk: [500, 1000] },
  { name: 'Common', emoji: '⚪', minWeight: 31, maxWeight: Infinity, value: 2, pct: 50, hp: [150, 400], atk: [150, 500] },
];
const HISTORICAL_TIER = { name: 'Mythic', emoji: '🏺', minWeight: 0, maxWeight: 0, value: 220, hp: [4000, 6000], atk: [4000, 6000] };
// Prismatic sits above even Mythic — the 3 flags in PRISMATIC_FLAGS above.
// Unlike historical flags, these CAN spawn naturally (see
// PRISMATIC_SPAWN_CHANCE in pickRandomCountry below), just unbelievably
// rarely, so finding one in the wild is a genuine, bragworthy event.
const PRISMATIC_TIER = { name: 'Prismatic', emoji: '🌈', minWeight: -1, maxWeight: -1, value: 4500, hp: [4000, 6000], atk: [6000, 9000] };
const PRISMATIC_SPAWN_CHANCE = 0.0001; // 0.01% per natural spawn roll

// Out of the box (before any admin touches `/flagsadmin rarity`), weight
// isn't flat — it's a deterministic pyramid distribution driven by each
// tier's `pct` share above (~50% Common down to ~2% Ultra Rare), so rarer
// balls are genuinely harder to find even on a server that never
// configures anything. The same country code always lands in the same
// bucket (and the same spot within it), so this doesn't reshuffle on
// restart; an admin override via `/flagsadmin rarity` always wins.
function defaultWeightFor(code) {
  const h = hashString(code);
  const pct = (h % 10000) / 100; // 0.00–99.99, uniform
  let cum = 0;
  for (const t of RARITY_TIERS) {
    cum += t.pct;
    if (pct < cum) {
      const span = (t.maxWeight === Infinity ? t.minWeight + 20 : t.maxWeight) - t.minWeight;
      return t.minWeight + (Math.floor(h / 10000) % (span + 1));
    }
  }
  return RARITY_TIERS[RARITY_TIERS.length - 1].minWeight;
}
function countryWeight(code) { return Math.max(1, data.flagRarity[code] ?? defaultWeightFor(code)); }
function rarityTierFor(code) {
  if (typeof code === 'string' && code.startsWith('prism:')) return PRISMATIC_TIER;
  if (typeof code === 'string' && code.startsWith('hist:')) return HISTORICAL_TIER;
  const w = countryWeight(code);
  return RARITY_TIERS.find((t) => w >= t.minWeight && w <= t.maxWeight) || RARITY_TIERS[RARITY_TIERS.length - 1];
}
// How much a caught instance is "worth" — its tier's base value, tripled
// for a shiny catch, doubled again if it came from a running event (so an
// event-sourced catch — "Tanzania, from the Christmas event" — is worth
// noticeably more than an ordinary one of the same country), and doubled
// again on top of that for an Easter egg catch.
function flagValue(inst) {
  const tier = rarityTierFor(inst.code);
  let value = tier.value;
  if (inst.special) value *= 3;
  if (inst.fromEvent) value *= 2;
  if (inst.easterEgg) value *= 2;
  return Math.round(value);
}

// Battle cards: every flag has its own HP/Attack, deterministic per
// country code (so, like a Pokédex, every Brazil anyone ever catches has
// the same BASE stats) within its tier's range, then nudged per-instance
// for a shiny (+20%) or event-tagged (+10%) catch so two copies of the
// same country aren't identical if one's special.
function baseStatsFor(code) {
  const tier = rarityTierFor(code);
  const h = hashString(`${code}:stats`);
  const hpSpan = tier.hp[1] - tier.hp[0];
  const atkSpan = tier.atk[1] - tier.atk[0];
  const hp = tier.hp[0] + (h % (hpSpan + 1));
  const atk = tier.atk[0] + (Math.floor(h / 97) % (atkSpan + 1));
  return { hp, atk };
}
function statsForInstance(inst) {
  const base = baseStatsFor(inst.code);
  let mult = 1;
  if (inst.special) mult *= 1.2;
  if (inst.fromEvent) mult *= 1.1;
  if (inst.easterEgg) mult *= 1.15;
  return { hp: Math.round(base.hp * mult), atk: Math.round(base.atk * mult) };
}

// Every flag has its own flavor special ability — deterministic per code
// (like base stats), so the same country/flag always rolls the same
// ability. These are flavor text alongside the HP/Attack stats; there's no
// battle engine resolving fights with them yet, just a Pokédex-style card.
const SPECIAL_ABILITIES = [
  { emoji: '⚡', name: 'Surge Strike', desc: 'Opens the fight with a burst of extra damage.' },
  { emoji: '🛡️', name: 'Iron Guard', desc: 'Shrugs off the first hit it takes almost entirely.' },
  { emoji: '🔥', name: 'Scorch', desc: 'Leaves lingering burn damage on whatever it hits.' },
  { emoji: '❄️', name: 'Deep Freeze', desc: 'Has a chance to freeze the opponent solid, skipping their turn.' },
  { emoji: '🌪️', name: 'Gale Force', desc: 'Always strikes first, no matter the stats.' },
  { emoji: '🩹', name: 'Second Wind', desc: 'Heals a chunk of HP back once per fight.' },
  { emoji: '🎯', name: 'Dead Aim', desc: 'Never misses.' },
  { emoji: '💥', name: 'Overclock', desc: 'Every third hit lands as a critical.' },
  { emoji: '🌑', name: 'Shadow Step', desc: 'Has a chance to dodge an incoming attack entirely.' },
  { emoji: '🔗', name: 'Binding Chains', desc: 'Weakens the opponent\'s attack for the rest of the fight.' },
  { emoji: '🧬', name: 'Adaptive Plating', desc: 'Gets tougher the longer the fight drags on.' },
  { emoji: '🌊', name: 'Riptide', desc: 'Hits twice in a row, back to back.' },
  { emoji: '🕯️', name: 'Last Stand', desc: 'Deals far more damage the lower its own HP gets.' },
  { emoji: '🧲', name: 'Drain Touch', desc: 'Heals itself for a portion of the damage it deals.' },
  { emoji: '🌈', name: 'Prism Burst', desc: 'Unleashes every element at once in a single dazzling hit.' },
];
function abilityForCode(code) {
  const h = hashString(`${code}:ability`);
  return SPECIAL_ABILITIES[h % SPECIAL_ABILITIES.length];
}

// Every single catchable flag also gets its own numbered rank — T1 is the
// single rarest flag in the whole dex, T<total> the single most common —
// on top of (not instead of) the named tiers above. The 3 Prismatic flags
// are rarer than anything else (T1-T3), then historical flags (rarer than
// any normal country since they never spawn on their own), then the rest
// ranked by spawn weight, rarest (lowest weight) first. Recomputed on
// demand — cheap enough (a few hundred entries) that there's no need to
// cache it.
function computeTierRanking() {
  const prismaticCodes = PRISMATIC_FLAGS.map((h) => h.code);
  const historicalCodes = HISTORICAL_FLAGS.map((h) => h.code);
  // Custom flags (`/flagsadmin custom create`) sit in the normal weighted
  // ladder alongside real countries, not the Mythic historical bucket —
  // only the true historical catalog gets that.
  const countryCodes = [...COUNTRIES, ...Object.values(data.flagCustom)]
    .sort((a, b) => countryWeight(a.code) - countryWeight(b.code) || a.name.localeCompare(b.name))
    .map((c) => c.code);
  return [...prismaticCodes, ...historicalCodes, ...countryCodes];
}
function tierRankFor(code) {
  const ranking = computeTierRanking();
  const idx = ranking.indexOf(code);
  return { rank: idx + 1, total: ranking.length };
}

// A running Luck boost (2x/4x/8x, set via `/flagsadmin luck set`) is a
// server-wide, temporary modifier — like the event system, `until: null`
// means it runs indefinitely until turned off by hand. Returns 1 (no
// effect) once it's expired or absent; the scheduler tick clears an
// expired one out of `data.flagLuck` so it doesn't linger forever.
function currentLuckMultiplier() {
  const luck = data.flagLuck;
  if (!luck) return 1;
  if (luck.until !== null && luck.until <= Date.now()) return 1;
  return luck.multiplier;
}

function pickRandomCountry() {
  // Prismatic flags are the rarest thing in the game by a wide margin —
  // roll for them first, before events or the normal weighted pool, so
  // nothing else can crowd out their ~0.0001% chance per natural spawn.
  if (Math.random() < PRISMATIC_SPAWN_CHANCE) {
    const picked = PRISMATIC_FLAGS[Math.floor(Math.random() * PRISMATIC_FLAGS.length)];
    return { ...picked }; // shallow copy — never mutate the shared catalog entry
  }
  // A running event only RARELY supplies the spawn (its own `chance`, e.g.
  // 15%) — the rest of the time spawning falls through to the normal
  // weighted pool below, exactly like real Ballsdex's limited-event balls.
  // An event template with no `names` saved (a wildcard event) can pull
  // ANY country, not just one fixed list — "the event command can be on
  // any ball, not 100% one ball".
  const active = data.flagActiveEvent;
  if (isEventLive(active)) {
    const tmpl = data.flagEvents[active.name];
    if (tmpl && Math.random() * 100 < (tmpl.chance ?? 15)) {
      const pool = tmpl.names.length ? tmpl.names.map((n) => findAnyFlagByName(n)).filter(Boolean) : COUNTRIES;
      if (pool.length) {
        const picked = pool[Math.floor(Math.random() * pool.length)];
        return { ...picked, fromEvent: active.name }; // shallow copy — never mutate the shared COUNTRIES/HISTORICAL_FLAGS entry
      }
    }
  }
  // Luck dampens the weight spread: raising a low (rare) weight to the
  // power of 1/luck pulls it proportionally closer to the common weights,
  // so rare countries become noticeably more competitive the higher the
  // multiplier goes. At luck 1 (no boost) this is a no-op — w^1 = w.
  const luck = currentLuckMultiplier();
  let total = 0;
  const entries = COUNTRIES.map((c) => { const w = Math.pow(countryWeight(c.code), 1 / luck); total += w; return { c, w }; });
  let r = Math.random() * total;
  for (const e of entries) { r -= e.w; if (r <= 0) return e.c; }
  return entries[entries.length - 1].c;
}

// Downsamples the real flag image then scales it back up with no
// smoothing, producing a pixelated "guess what this is" version — the
// same role the un-labelled artwork plays in real Ballsdex. Returns null
// (and the caller falls back to the plain flag with a text hint) if
// @napi-rs/canvas isn't installed or the image can't be fetched.
async function renderPixelatedFlag(code) {
  if (!canvasLib || !canvasLib.loadImage) return null;
  try {
    const img = await canvasLib.loadImage(flagImageUrl(code));
    const W = 320;
    const H = Math.max(40, Math.round(W * (img.height / img.width)));
    const tiny = canvasLib.createCanvas(14, Math.max(8, Math.round(14 * (H / W))));
    tiny.getContext('2d').drawImage(img, 0, 0, tiny.width, tiny.height);
    const out = canvasLib.createCanvas(W, H);
    const octx = out.getContext('2d');
    octx.imageSmoothingEnabled = false;
    octx.drawImage(tiny, 0, 0, W, H);
    return out.toBuffer('image/png');
  } catch (err) { console.error('Flag pixelation failed:', err.message || err); return null; }
}

// Catch/Hint buttons on every spawn — these are the reliable way to catch a
// flag: button clicks never need the privileged Message Content intent, so
// they still work even if that intent isn't (or can't be) turned on in the
// Developer Portal. Typing the name in chat still works too, as a second
// path, whenever Message Content is enabled.
function flagSpawnButtonsRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('flag_catch_btn').setLabel('Catch').setEmoji('🎣').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('flag_hint_btn').setLabel('Hint').setEmoji('💡').setStyle(ButtonStyle.Secondary),
  );
}
function buildFlagHint(pending) {
  const letters = pending.name.replace(/[^a-zA-Z]/g, '').length;
  const words = pending.name.trim().split(/\s+/).length;
  return `Starts with **${pending.name.trim()[0].toUpperCase()}**, ${letters} letters${words > 1 ? ` across ${words} words` : ''}.`;
}

async function spawnFlag(guild, channelId, forcedCountry, forcedSpecial, isEasterEgg) {
  const channel = guild.channels.cache.get(channelId);
  if (!channel?.isTextBased?.()) return;
  const country = forcedCountry || pickRandomCountry();
  const special = forcedSpecial ?? Math.random() < 0.02;
  const tipLine = data.flagConfig.tips ? 'Type the **country name** here, or hit **Catch** below, to catch it!' : 'Type its name, or hit **Catch**, to catch it!';
  let eventLine = '';
  if (country.fromEvent) {
    const tmpl = data.flagEvents[country.fromEvent];
    eventLine = `\n📅 Part of the **${country.fromEvent}** event — worth more!${tmpl?.flavor ? ` _${tmpl.flavor}_` : ''}`;
  }
  if (isEasterEgg) eventLine += '\n🥚 A secret **Easter egg** flag — worth double!';
  const embed = new EmbedBuilder().setTitle(isEasterEgg ? '🥚 A secret Easter egg flag appeared!' : '🌍 A wild flag appeared!').setDescription(tipLine + eventLine).setColor(isEasterEgg ? 0xe67e22 : 0x2ecc71).setImage('attachment://flag.png');
  let files = [];
  const pixelated = await renderPixelatedFlag(country.code);
  if (pixelated) {
    files = [new AttachmentBuilder(pixelated, { name: 'flag.png' })];
  } else {
    embed.setImage(flagImageUrl(country.code)).setDescription(`${tipLine}\n_(install @napi-rs/canvas for a blurred guessing image)_${eventLine}`);
  }
  const msg = await channel.send({ embeds: [embed], files, components: [flagSpawnButtonsRow()] }).catch(() => null);
  if (!msg) return;
  getFlagRuntime(guild.id).pendingByMessage.set(msg.id, { code: country.code, name: country.name, special, fromEvent: country.fromEvent || null, easterEgg: !!isEasterEgg, messageId: msg.id, channelId, spawnedAt: Date.now() });
}

// Core catch logic, shared by both catch paths (typing the name in chat, or
// the Catch button's modal). Returns null if the flag was already caught
// (e.g. someone else beat them to it between opening the modal and
// submitting it) so each caller can report that instead of double-awarding.
async function finalizeCatch(guildId, user, pending) {
  const runtime = getFlagRuntime(guildId);
  if (runtime.pendingByMessage.get(pending.messageId) !== pending) return null; // already caught — avoid a double-catch race
  runtime.pendingByMessage.delete(pending.messageId);
  const uid = user.id;
  const list = (data.flagCollections[uid] ??= []);
  const instance = { id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, code: pending.code, name: pending.name, special: pending.special, fromEvent: pending.fromEvent || null, easterEgg: pending.easterEgg || false, caughtAt: Date.now(), favorite: false };
  list.push(instance);
  const newlyUnlocked = checkAchievements(uid);
  saveData(data);
  const tier = rarityTierFor(instance.code);
  const value = flagValue(instance);
  const tmpl = instance.fromEvent ? data.flagEvents[instance.fromEvent] : null;
  const lines = [pending.special ? 'A **shiny** catch — lucky!' : 'Added to their collection.'];
  lines.push(`${tier.emoji} **${tier.name}** — worth **${value}**.`);
  if (instance.fromEvent) lines.push(`📅 From the **${instance.fromEvent}** event!${tmpl?.flavor ? ` _${tmpl.flavor}_` : ''}`);
  if (instance.easterEgg) lines.push('🥚 A secret **Easter egg** catch — worth double!');
  const embed = new EmbedBuilder().setTitle(`${pending.special ? '✨ ' : ''}${pending.easterEgg ? '🥚 ' : ''}${user.username} caught ${pending.name}!`)
    .setThumbnail(flagImageUrl(pending.code)).setColor(pending.special ? 0xf1c40f : (pending.easterEgg ? 0xe67e22 : 0x3498db))
    .setDescription(lines.join('\n'));
  return { embed, newlyUnlocked };
}

async function catchFlag(message, pending) {
  const result = await finalizeCatch(message.guild.id, message.author, pending);
  if (!result) return;
  await message.reply({ embeds: [result.embed], allowedMentions: { repliedUser: false } }).catch(() => message.channel.send({ embeds: [result.embed] }).catch(() => {}));
  if (result.newlyUnlocked.length) await message.channel.send({ embeds: [achievementUnlockEmbed(message.author, result.newlyUnlocked)] }).catch(() => {});
}

async function catchFlagFromInteraction(submitted, pending) {
  const result = await finalizeCatch(submitted.guild.id, submitted.user, pending);
  if (!result) { await submitted.reply({ content: 'Too slow — someone already caught that one.', ephemeral: true }).catch(() => {}); return; }
  await submitted.reply({ embeds: [result.embed] }).catch(() => {});
  if (result.newlyUnlocked.length) await submitted.followUp({ embeds: [achievementUnlockEmbed(submitted.user, result.newlyUnlocked)] }).catch(() => {});
}

async function handleFlagMessage(message) {
  if (message.author.bot || !message.guild) return;
  const cfg = data.flagConfig;
  if (!cfg.enabled || !cfg.channelId || message.channelId !== cfg.channelId) return;
  if (cfg.lockdown) return;
  if (data.flagBlacklist[message.author.id]) return;
  const runtime = getFlagRuntime(message.guild.id);
  if (!runtime.pendingByMessage.size) return; // spawning itself is time-based now (see the scheduler below), not message-driven

  const guess = resolveCountryGuess(message.content);
  if (!guess) return;
  // Several flags can be sitting uncaught at once (spawn-bombs, or an admin
  // force-spawn landing on top of a natural one) — match the guess against
  // whichever pending flag it fits, oldest first, not just "the" one.
  for (const pending of runtime.pendingByMessage.values()) {
    if (guess.code === pending.code) { await catchFlag(message, pending); return; }
  }
}

// Ends the currently-running event (if any) and files it into
// flagEventHistory so it's easy to find and start again later — the
// template itself (data.flagEvents[name]) is never touched here, so it
// stays reusable regardless of why this run ended. Called both when an
// admin runs `/flagsadmin event stop` and when a timed event's `until`
// is reached on its own (an indefinite event, `until: null`, only ever
// ends this way via the manual stop).
function endActiveEvent(guild, reason) {
  const active = data.flagActiveEvent;
  if (!active) return;
  const history = (data.flagEventHistory ??= []);
  history.unshift({ name: active.name, startedAt: active.startedAt, endedAt: Date.now() });
  if (history.length > 20) history.length = 20;
  data.flagActiveEvent = null;
  saveData(data);
  if (reason === 'expired' && guild && data.flagConfig.channelId) {
    const channel = guild.channels.cache.get(data.flagConfig.channelId);
    if (channel?.isTextBased?.()) {
      channel.send(`⏳ The **${active.name}** event has ended. Check \`/flagsadmin event history\` to start it again whenever you want.`).catch(() => {});
    }
  }
}

// Spawns flags on a timer (every minMinutes-maxMinutes, default 10-15) in
// every enabled server, instead of counting chat messages — so a flag shows
// up on a schedule even in a quiet server. Checked every 20s rather than
// with one setTimeout per guild, so enabling/disabling or changing the
// interval via /flagsconfig or /flagsadmin cooldown takes effect on the
// next tick with no timers to cancel and reschedule by hand. This same
// tick also closes out a timed event once its `until` passes — an
// indefinite one (`until: null`) just keeps running until stopped by hand.
setInterval(() => {
  for (const guild of client.guilds.cache.values()) {
    guildContext.run({ guildId: guild.id }, async () => {
      try {
        const active = data.flagActiveEvent;
        if (active && active.until !== null && active.until <= Date.now()) endActiveEvent(guild, 'expired');
        const luck = data.flagLuck;
        if (luck && luck.until !== null && luck.until <= Date.now()) {
          data.flagLuck = null;
          saveData(data);
          if (data.flagConfig.channelId) {
            const channel = guild.channels.cache.get(data.flagConfig.channelId);
            if (channel?.isTextBased?.()) channel.send(`🍀 The **${luck.multiplier}x Luck** boost has worn off.`).catch(() => {});
          }
        }
        const cfg = data.flagConfig;
        if (!cfg.enabled || !cfg.channelId || cfg.lockdown) return;
        const runtime = getFlagRuntime(guild.id);
        // Easter eggs run on their own ~2-4 hour timer, independent of the
        // normal natural-spawn cooldown — they can land even while another
        // flag is still sitting out there uncaught, same as an admin force-spawn.
        if (!runtime.nextEasterEggAt) runtime.nextEasterEggAt = Date.now() + nextEasterEggDelayMs();
        if (Date.now() >= runtime.nextEasterEggAt) {
          runtime.nextEasterEggAt = Date.now() + nextEasterEggDelayMs();
          const picked = PRISMATIC_FLAGS.length && Math.random() < 0.1
            ? { ...PRISMATIC_FLAGS[Math.floor(Math.random() * PRISMATIC_FLAGS.length)] }
            : null;
          await spawnFlag(guild, cfg.channelId, picked, undefined, true);
        }
        if (runtime.pendingByMessage.size) return; // don't let natural spawning pile more on top of an uncaught flag (an admin force-spawn can still do that on purpose)
        if (!runtime.nextSpawnAt) { runtime.nextSpawnAt = Date.now() + nextSpawnDelayMs(cfg); return; } // just enabled — schedule the first one, don't spawn instantly
        if (Date.now() < runtime.nextSpawnAt) return;
        runtime.nextSpawnAt = Date.now() + nextSpawnDelayMs(cfg);
        await spawnFlag(guild, cfg.channelId);
      } catch (err) { console.error('Scheduled flag spawn failed:', err); }
    });
  }
}, 20 * 1000);

function flagInstanceLabel(inst) { return `${inst.special ? '✨ ' : ''}${inst.easterEgg ? '🥚 ' : ''}${inst.name} (#${inst.id.slice(-5)})`; }
function findAnyFlagByName(name) {
  return COUNTRIES.find((c) => c.name === name)
    || HISTORICAL_FLAGS.find((c) => c.name === name)
    || PRISMATIC_FLAGS.find((c) => c.name === name)
    || Object.values(data.flagCustom).find((c) => c.name === name)
    || null;
}
// Reverse of findAnyFlagByName — the display name for any flag code, used
// by the rarity ranking list below.
function nameForCode(code) {
  if (typeof code === 'string' && code.startsWith('prism:')) return PRISMATIC_FLAGS.find((c) => c.code === code)?.name || code;
  if (typeof code === 'string' && code.startsWith('hist:')) return HISTORICAL_FLAGS.find((c) => c.code === code)?.name || code;
  if (typeof code === 'string' && code.startsWith('custom:')) return data.flagCustom[code]?.name || code;
  return COUNTRIES.find((c) => c.code === code)?.name || code;
}
function tradeEmbed(session) {
  const sideText = (items) => (items.length ? items.map((i) => `${i.special ? '✨ ' : ''}${i.name}`).join('\n') : '_nothing yet_');
  return new EmbedBuilder().setTitle('🔄 Flag Trade').setColor(0xe67e22).addFields(
    { name: `<@${session.userA}>${session.lockedA ? ' ✅ locked in' : ''}`, value: sideText(session.itemsA), inline: true },
    { name: `<@${session.userB}>${session.lockedB ? ' ✅ locked in' : ''}`, value: sideText(session.itemsB), inline: true },
  );
}
function tradeButtonsRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ja_trade_lock').setLabel('🔒 Lock In').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('ja_trade_cancel').setLabel('❌ Cancel').setStyle(ButtonStyle.Danger),
  );
}
function findActiveTradeKeyForUser(guildId, userId) {
  for (const [k, t] of activeTrades) { if (t.guildId === guildId && (t.userA === userId || t.userB === userId)) return k; }
  return null;
}
async function updateTradeMessage(session, extra) {
  try {
    const channel = client.channels.cache.get(session.channelId);
    const msg = channel && await channel.messages.fetch(session.messageId).catch(() => null);
    if (msg) await msg.edit({ embeds: [extra?.footer ? tradeEmbed(session).setFooter({ text: extra.footer }) : tradeEmbed(session)], components: extra?.done ? [] : [tradeButtonsRow()] });
  } catch (err) { console.error('Trade message update failed:', err); }
}
function recordTradeHistory(guildId, userId, withUserId, gave, got) {
  const store = (data.guilds[guildId] ??= newGuildStore());
  const list = (store.flagTradeHistory[userId] ??= []);
  list.unshift({ withUserId, gave, got, at: Date.now() });
  if (list.length > 50) list.length = 50;
}

// ---------- FlagsDex achievements (like Ballsdex's ones, reskinned) ----------
const ACHIEVEMENTS = [
  { id: 'first_catch', name: 'First Flag', emoji: '🥇', desc: 'Catch your first flag.', check: (s) => s.total >= 1 },
  { id: 'ten_catches', name: 'Getting Started', emoji: '🌱', desc: 'Catch 10 flags.', check: (s) => s.total >= 10 },
  { id: 'fifty_catches', name: 'Frequent Flyer', emoji: '✈️', desc: 'Catch 50 flags.', check: (s) => s.total >= 50 },
  { id: 'hundred_catches', name: 'Flag Fanatic', emoji: '💯', desc: 'Catch 100 flags.', check: (s) => s.total >= 100 },
  { id: 'first_shiny', name: 'Shiny!', emoji: '✨', desc: 'Catch your first shiny flag.', check: (s) => s.shiny >= 1 },
  { id: 'five_shiny', name: 'Lucky Streak', emoji: '🍀', desc: 'Catch 5 shiny flags.', check: (s) => s.shiny >= 5 },
  { id: 'quarter_dex', name: 'Quarter Dex', emoji: '🗺️', desc: 'Catch 25% of all countries.', check: (s) => s.unique >= Math.ceil(COUNTRIES.length * 0.25) },
  { id: 'half_dex', name: 'Half Dex', emoji: '🌍', desc: 'Catch 50% of all countries.', check: (s) => s.unique >= Math.ceil(COUNTRIES.length * 0.5) },
  { id: 'full_dex', name: 'FlagsDex Complete', emoji: '👑', desc: 'Catch every country in the dex.', check: (s) => s.unique >= COUNTRIES.length },
  { id: 'first_trade', name: 'Trader', emoji: '🔄', desc: 'Complete your first trade.', check: (s) => s.trades >= 1 },
  { id: 'ten_trades', name: 'Dealmaker', emoji: '🤝', desc: 'Complete 10 trades.', check: (s) => s.trades >= 10 },
  { id: 'historical_collector', name: 'History Buff', emoji: '🏺', desc: 'Own a historical flag.', check: (s) => s.historical >= 1 },
  { id: 'duplicate_hoarder', name: 'Hoarder', emoji: '📦', desc: 'Have 5 duplicates of the same country.', check: (s) => s.maxDupe >= 5 },
  { id: 'generous', name: 'Generous', emoji: '🎁', desc: 'Give away a flag for free.', check: (s) => s.given >= 1 },
];

// Computes achievement-relevant stats straight from a per-guild store
// object (never the ALS data.* accessors — this gets called both from
// one-shot interaction handlers AND from the /trade lock-in collector,
// which runs outside guildContext.run(), so it must only ever touch a
// store that's already been resolved explicitly by the caller).
function computeFlagStats(store, userId) {
  const list = store.flagCollections[userId] || [];
  const counts = {};
  for (const inst of list) counts[inst.name] = (counts[inst.name] || 0) + 1;
  return {
    total: list.length,
    unique: Object.keys(counts).length,
    shiny: list.filter((i) => i.special).length,
    historical: list.filter((i) => String(i.code).startsWith('hist:')).length,
    trades: (store.flagTradeHistory[userId] || []).length,
    maxDupe: Object.values(counts).reduce((m, c) => Math.max(m, c), 0),
    given: (store.flagGivenCount && store.flagGivenCount[userId]) || 0,
  };
}
// Returns the achievements newly unlocked this call (and persists them into
// the store). Caller decides whether/how to announce them.
function checkAchievementsForStore(store, userId) {
  const stats = computeFlagStats(store, userId);
  const unlocked = (store.flagAchievements[userId] ??= []);
  const newly = [];
  for (const ach of ACHIEVEMENTS) {
    if (!unlocked.includes(ach.id) && ach.check(stats)) { unlocked.push(ach.id); newly.push(ach); }
  }
  return newly;
}
// Convenience wrapper for one-shot interaction/message handlers that are
// still inside guildContext.run() — resolves the current guild's store via
// the same ALS context the data.* accessors use.
function checkAchievements(userId) {
  const store = (data.guilds[currentGuildId()] ??= newGuildStore());
  return checkAchievementsForStore(store, userId);
}
function achievementUnlockEmbed(user, newly) {
  return new EmbedBuilder().setTitle('🏆 Achievement Unlocked!').setColor(0xf1c40f)
    .setDescription(newly.map((a) => `${a.emoji} **${a.name}** — ${a.desc}`).join('\n'))
    .setFooter({ text: user.username });
}

// Owner-only commands (/commentary, /execute). Only this Discord user id may use them.
const OWNER_IDS = new Set(['1198527966972477505', '1446192510593662976', '1210348629378867240', '1412118143706595372', ...(process.env.OWNER_ID ? process.env.OWNER_ID.split(',').map((x) => x.trim()) : [])]);

// Pings OWNER_IDS by DM whenever an admin uses /flagsadmin spawn, since a
// forced spawn skips the normal timed spawn and is easy to miss.
async function notifyOwnersOfAdminSpawn(guild, admin, label, amount) {
  const text = `🌍 **${admin.username}** force-spawned ${amount > 1 ? `**${amount}x** ` : ''}${label} in **${guild.name}** via \`/flagsadmin spawn\`.`;
  for (const ownerId of OWNER_IDS) {
    const user = await client.users.fetch(ownerId).catch(() => null);
    if (user) await user.send(text).catch(() => {});
  }
}
const handleInteraction = (interaction) => guildContext.run({ guildId: interaction.guildId || null }, async () => {
  try {
    if (interaction.isAutocomplete()) {
      const focused = interaction.options.getFocused(true);
      if (focused.name === 'country' && ['flags', 'trade', 'flagsadmin'].includes(interaction.commandName)) {
        const q = focused.value.toLowerCase();
        // /flagsadmin can also force-spawn/give the historical catalog, the
        // Prismatic catalog, and any custom flags — everyone else only ever deals in real countries.
        const pool = interaction.commandName === 'flagsadmin'
          ? [...COUNTRIES, ...HISTORICAL_FLAGS.map((h) => ({ name: `🏺 ${h.name}` })), ...PRISMATIC_FLAGS.map((h) => ({ name: `🌈 ${h.name}` })), ...Object.values(data.flagCustom).map((c) => ({ name: `🎨 ${c.name}` }))]
          : COUNTRIES;
        await interaction.respond(pool.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 25).map((c) => ({ name: c.name, value: c.name.replace('🏺 ', '').replace('🌈 ', '').replace('🎨 ', '') })));
        return;
      }
      if (focused.name === 'flag' && ['flags', 'trade', 'flagsadmin'].includes(interaction.commandName)) {
        const q = focused.value.toLowerCase();
        // /flagsadmin targets another user's collection; everything else is the caller's own.
        const ownerId = interaction.commandName === 'flagsadmin' ? interaction.options.getUser('user')?.id : interaction.user.id;
        const pool = (ownerId && data.flagCollections[ownerId]) || [];
        const matches = pool.filter((inst) => inst.name.toLowerCase().includes(q)).slice(0, 25).map((inst) => ({ name: flagInstanceLabel(inst), value: inst.id }));
        await interaction.respond(matches);
        return;
      }
      if (focused.name === 'name' && interaction.commandName === 'flagsadmin' && interaction.options.getSubcommandGroup(false) === 'event') {
        const q = focused.value.toLowerCase();
        const matches = Object.keys(data.flagEvents).filter((n) => n.toLowerCase().includes(q)).slice(0, 25).map((n) => ({ name: n, value: n }));
        await interaction.respond(matches);
        return;
      }
      if (focused.name === 'name' && interaction.commandName === 'flagsadmin' && interaction.options.getSubcommandGroup(false) === 'custom') {
        const q = focused.value.toLowerCase();
        const matches = Object.values(data.flagCustom).filter((c) => c.name.toLowerCase().includes(q)).slice(0, 25).map((c) => ({ name: c.name, value: c.name }));
        await interaction.respond(matches);
        return;
      }
      // `/flagsadmin spawn`'s `event` option — this never had an
      // autocomplete handler, so Discord always showed an empty dropdown
      // and typing a saved event's name by hand had to match the stored
      // key exactly (case/spacing and all) or it failed with "No saved
      // event called ...", which is why a genuinely-saved event looked
      // like it didn't exist.
      if (focused.name === 'event' && interaction.commandName === 'flagsadmin' && interaction.options.getSubcommand(false) === 'spawn') {
        const q = focused.value.toLowerCase();
        const matches = Object.keys(data.flagEvents).filter((n) => n.toLowerCase().includes(q)).slice(0, 25).map((n) => ({ name: n, value: n }));
        await interaction.respond(matches);
        return;
      }
      await interaction.respond([]);
      return;
    }

    if (interaction.isButton()) {
      const id = interaction.customId;
      // FlagsDex's Catch/Hint buttons live on the spawn message itself
      // (not a time-limited local collector), since a flag can sit
      // uncaught for a long time — any click looks up THIS message's own
      // pending flag by id, not just "the" guild-wide one, so a spawn-bomb
      // or an admin force-spawn landing on top of another spawn doesn't
      // make every earlier message uncatchable.
      if (id === 'flag_catch_btn') {
        if (!interaction.guild) return;
        const runtime = getFlagRuntime(interaction.guild.id);
        const pending = runtime.pendingByMessage.get(interaction.message.id);
        if (!pending) { await interaction.reply({ content: 'That flag has already been caught (or none is up right now).', ephemeral: true }); return; }
        const modal = new ModalBuilder().setCustomId('flag_catch_modal').setTitle('Catch the flag!')
          .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('guess').setLabel('Country name').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(60)));
        await interaction.showModal(modal);
        let submitted;
        try { submitted = await interaction.awaitModalSubmit({ filter: (m) => m.user.id === interaction.user.id, time: 30000 }); }
        catch { return; } // they didn't submit in time — nothing to do
        const guessRaw = submitted.fields.getTextInputValue('guess');
        const fresh = runtime.pendingByMessage.get(interaction.message.id); // re-check — time passed while the modal was open
        if (!fresh) { await submitted.reply({ content: 'Too slow — that flag was already caught.', ephemeral: true }).catch(() => {}); return; }
        const guess = resolveCountryGuess(guessRaw);
        if (!guess || guess.code !== fresh.code) { await submitted.reply({ content: '❌ Not quite — give it another go!', ephemeral: true }).catch(() => {}); return; }
        await catchFlagFromInteraction(submitted, fresh);
        return;
      }
      if (id === 'flag_hint_btn') {
        if (!interaction.guild) return;
        const runtime = getFlagRuntime(interaction.guild.id);
        const pending = runtime.pendingByMessage.get(interaction.message.id);
        if (!pending) { await interaction.reply({ content: 'No flag is up right now (this one has already been caught).', ephemeral: true }); return; }
        await interaction.reply({ content: `💡 ${buildFlagHint(pending)}`, ephemeral: true });
        return;
      }
    }

    if (!interaction.isChatInputCommand() || !interaction.guild) return;
    const name = interaction.commandName;
    const sub = interaction.options.getSubcommand(false);

    if (name === 'help') {
      await interaction.reply({
        ephemeral: true,
        content: '```\n' +
          'COMMANDS:\n' +
          '/flags list/info/last/favorite/give/count/duplicates/compare/\n' +
          '            collection/redeem (FlagsDex: flags spawn on a\n' +
          '            timer — hit Catch or type the country name to\n' +
          '            catch one; redeem trades duplicates for a rarer\n' +
          '            flag, maybe even an event one)\n' +
          '/trade start/add/remove/cancel/history (trade caught flags)\n' +
          '/collector settings/info, /collector friend, /collector block\n' +
          '/flagsconfig (admins: set up the FlagsDex spawn channel)\n' +
          '/flagsadmin (admins: spawn/give any flag incl. historical\n' +
          '            ones — optionally tagged shiny and/or with a saved\n' +
          '            event — blacklist, rarity, lockdown, events, etc.)\n' +
          '/flagsadmin event create/start/stop/list/history/delete\n' +
          '            (reusable, rare bonus-flag events, any flag list or\n' +
          '            wildcard — run them as long as you want, or with\n' +
          '            no time limit at all)\n' +
          '/flagsadmin luck set/off/status (2x/4x/8x Luck boosts — make\n' +
          '            rarer flags noticeably more likely to spawn)\n' +
          '/flagsadmin custom create/list/delete (make your own flag with\n' +
          '            a name and image, local to this server — behaves\n' +
          '            like a historical flag: admin spawn/give only)\n' +
          '/flagsdex about/achievements/rarities/ranking (how it\n' +
          '            works, unlockables, rarity tiers, and the full\n' +
          '            flag-by-flag ranking from rarest to most common)\n' +
          '🌈 Prismatic flags (3 of them) can spawn naturally at an\n' +
          '            astronomically low rate, and 🥚 Easter egg flags\n' +
          '            show up on their own every couple of hours — both\n' +
          '            worth extra. Every flag has its own special ability,\n' +
          '            and /flags info is now public for everyone to see.\n' +
          '```',
      });
      return;
    }

    if (name === 'flags') {
      const sub = interaction.options.getSubcommand();
      const targetUser = interaction.options.getUser('user') || interaction.user;
      const canView = (uid) => uid === interaction.user.id || !data.flagPrivate[uid] || data.flagFriends[uid]?.includes(interaction.user.id);

      if (sub === 'list') {
        if (!canView(targetUser.id)) { await interaction.reply({ content: `🔒 **${targetUser.username}**'s collection is private.`, ephemeral: true }); return; }
        const list = data.flagCollections[targetUser.id] || [];
        if (!list.length) { await interaction.reply({ content: `${targetUser.id === interaction.user.id ? "You haven't" : `**${targetUser.username}** hasn't`} caught any flags yet.`, ephemeral: targetUser.id === interaction.user.id, allowedMentions: { parse: [] } }); return; }
        const grouped = {};
        for (const inst of list) { (grouped[inst.name] ??= []).push(inst); }
        const lines = Object.entries(grouped).sort((a, b) => a[0].localeCompare(b[0])).map(([cname, insts]) => {
          const specials = insts.filter((i) => i.special).length;
          return `${insts.some((i) => i.favorite) ? '⭐ ' : ''}**${cname}** ×${insts.length}${specials ? ` (✨${specials})` : ''}`;
        });
        const embed = new EmbedBuilder().setTitle(`🌍 ${targetUser.username}'s Flags (${list.length} total, ${Object.keys(grouped).length} unique)`).setColor(0x3498db)
          .setDescription(lines.slice(0, 60).join('\n') + (lines.length > 60 ? `\n...and ${lines.length - 60} more` : ''));
        await interaction.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'info') {
        const flagId = interaction.options.getString('flag');
        const list = data.flagCollections[interaction.user.id] || [];
        const inst = list.find((i) => i.id === flagId);
        if (!inst) { await interaction.reply({ content: "Couldn't find that flag in your collection.", ephemeral: true }); return; }
        const tier = rarityTierFor(inst.code);
        const { rank, total } = tierRankFor(inst.code);
        const stats = statsForInstance(inst);
        const ability = abilityForCode(inst.code);
        const embed = new EmbedBuilder().setTitle(`${inst.special ? '✨ ' : ''}${inst.easterEgg ? '🥚 ' : ''}${inst.name}`).setColor(inst.special ? 0xf1c40f : 0x3498db)
          .setThumbnail(flagImageUrl(inst.code)).addFields(
            { name: 'Rarity', value: `${tier.emoji} ${tier.name} (T${rank}/T${total})`, inline: true },
            { name: 'Worth', value: `${flagValue(inst)}`, inline: true },
            { name: 'Caught', value: `<t:${Math.floor(inst.caughtAt / 1000)}:R>`, inline: true },
            { name: '❤️ HP', value: `${stats.hp}`, inline: true },
            { name: '⚔️ Attack', value: `${stats.atk}`, inline: true },
            { name: `${ability.emoji} Ability`, value: `**${ability.name}** — ${ability.desc}`, inline: false },
            { name: 'Favorite', value: inst.favorite ? 'Yes ⭐' : 'No', inline: true },
            { name: 'From event', value: inst.fromEvent ? `📅 ${inst.fromEvent}` : (inst.easterEgg ? '🥚 Easter egg' : '—'), inline: true },
            { name: 'ID', value: `#${inst.id.slice(-5)}`, inline: true },
          );
        // Shown openly, not ephemerally — a card is something to show off, not
        // a private detail only the owner can see.
        await interaction.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'last') {
        if (!canView(targetUser.id)) { await interaction.reply({ content: `🔒 **${targetUser.username}**'s collection is private.`, ephemeral: true }); return; }
        const list = data.flagCollections[targetUser.id] || [];
        if (!list.length) { await interaction.reply({ content: `${targetUser.id === interaction.user.id ? "You haven't" : `**${targetUser.username}** hasn't`} caught any flags yet.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
        const inst = list[list.length - 1];
        const embed = new EmbedBuilder().setTitle(`${inst.special ? '✨ ' : ''}Last catch: ${inst.name}`).setColor(inst.special ? 0xf1c40f : 0x3498db)
          .setThumbnail(flagImageUrl(inst.code)).setDescription(`Caught <t:${Math.floor(inst.caughtAt / 1000)}:R> by **${targetUser.username}**`);
        await interaction.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'favorite') {
        const flagId = interaction.options.getString('flag');
        const list = data.flagCollections[interaction.user.id] || [];
        const inst = list.find((i) => i.id === flagId);
        if (!inst) { await interaction.reply({ content: "Couldn't find that flag in your collection.", ephemeral: true }); return; }
        inst.favorite = !inst.favorite;
        saveData(data);
        await interaction.reply({ content: `${inst.favorite ? '⭐ Favorited' : 'Un-favorited'} **${inst.name}** (#${inst.id.slice(-5)}).`, ephemeral: true });
        return;
      }

      if (sub === 'give') {
        const target = interaction.options.getUser('user');
        const flagId = interaction.options.getString('flag');
        if (target.id === interaction.user.id) { await interaction.reply({ content: "You can't give a flag to yourself.", ephemeral: true }); return; }
        if (target.bot) { await interaction.reply({ content: "Bots can't collect flags.", ephemeral: true }); return; }
        if (data.flagBlocked[target.id]?.includes(interaction.user.id)) { await interaction.reply({ content: `**${target.username}** has blocked you from giving them flags.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
        const list = data.flagCollections[interaction.user.id] || [];
        const idx = list.findIndex((i) => i.id === flagId);
        if (idx === -1) { await interaction.reply({ content: "Couldn't find that flag in your collection.", ephemeral: true }); return; }
        const [inst] = list.splice(idx, 1);
        (data.flagCollections[target.id] ??= []).push(inst);
        data.flagGivenCount[interaction.user.id] = (data.flagGivenCount[interaction.user.id] || 0) + 1;
        const newlyGiver = checkAchievements(interaction.user.id);
        const newlyReceiver = checkAchievements(target.id);
        saveData(data);
        await interaction.reply({ content: `✅ Gave **${inst.name}** (#${inst.id.slice(-5)}) to **${target.username}**.`, allowedMentions: { parse: [] } });
        if (newlyGiver.length) await interaction.followUp({ embeds: [achievementUnlockEmbed(interaction.user, newlyGiver)] }).catch(() => {});
        if (newlyReceiver.length) await interaction.followUp({ content: `<@${target.id}>`, embeds: [achievementUnlockEmbed(target, newlyReceiver)], allowedMentions: { users: [target.id] } }).catch(() => {});
        return;
      }

      if (sub === 'count') {
        const countryName = interaction.options.getString('country');
        const list = data.flagCollections[interaction.user.id] || [];
        const filtered = countryName ? list.filter((i) => i.name === countryName) : list;
        await interaction.reply({ content: countryName ? `You have **${filtered.length}** ${countryName}.` : `You've caught **${filtered.length}** flags total.`, ephemeral: true });
        return;
      }

      if (sub === 'duplicates') {
        const list = data.flagCollections[interaction.user.id] || [];
        const grouped = {};
        for (const inst of list) { (grouped[inst.name] ??= []).push(inst); }
        const dupes = Object.entries(grouped).filter(([, insts]) => insts.length > 1).sort((a, b) => b[1].length - a[1].length);
        if (!dupes.length) { await interaction.reply({ content: "You don't have any duplicates.", ephemeral: true }); return; }
        const embed = new EmbedBuilder().setTitle('📑 Your duplicates').setColor(0x9b59b6)
          .setDescription(dupes.map(([cname, insts]) => `**${cname}** ×${insts.length}`).join('\n'));
        await interaction.reply({ embeds: [embed], ephemeral: true });
        return;
      }

      if (sub === 'compare') {
        const target = interaction.options.getUser('user');
        const mine = new Set((data.flagCollections[interaction.user.id] || []).map((i) => i.name));
        const theirs = new Set((data.flagCollections[target.id] || []).map((i) => i.name));
        const onlyMine = [...mine].filter((n) => !theirs.has(n));
        const onlyTheirs = [...theirs].filter((n) => !mine.has(n));
        const shared = [...mine].filter((n) => theirs.has(n));
        const embed = new EmbedBuilder().setTitle(`🔍 ${interaction.user.username} vs ${target.username}`).setColor(0x95a5a6).addFields(
          { name: `Only ${interaction.user.username} has (${onlyMine.length})`, value: onlyMine.slice(0, 20).join(', ') || '_none_', inline: false },
          { name: `Only ${target.username} has (${onlyTheirs.length})`, value: onlyTheirs.slice(0, 20).join(', ') || '_none_', inline: false },
          { name: `Both have (${shared.length})`, value: `${shared.length} countries in common`, inline: false },
        );
        await interaction.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'collection') {
        if (!canView(targetUser.id)) { await interaction.reply({ content: `🔒 **${targetUser.username}**'s collection is private.`, ephemeral: true }); return; }
        const list = data.flagCollections[targetUser.id] || [];
        const unique = new Set(list.map((i) => i.name));
        const totalCatchable = COUNTRIES.length;
        const pct = Math.round((unique.size / totalCatchable) * 100);
        const totalWorth = list.reduce((sum, i) => sum + flagValue(i), 0);
        const embed = new EmbedBuilder().setTitle(`📊 ${targetUser.username}'s FlagsDex progress`).setColor(0x2ecc71)
          .setDescription(`**${unique.size} / ${totalCatchable}** countries (${pct}%)\n${list.length} flags caught in total, ${list.filter((i) => i.special).length} shiny, ${list.filter((i) => i.fromEvent).length} from events.\n💰 Total worth: **${totalWorth}**`);
        await interaction.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'redeem') {
        const baseFlagId = interaction.options.getString('flag');
        const count = interaction.options.getInteger('count') || 5;
        const list = (data.flagCollections[interaction.user.id] ??= []);
        const base = list.find((i) => i.id === baseFlagId);
        if (!base) { await interaction.reply({ content: "Couldn't find that flag in your collection.", ephemeral: true }); return; }
        if (base.favorite) { await interaction.reply({ content: `**${base.name}** is favorited — un-favorite it first with \`/flags favorite\` if you want to redeem copies of it.`, ephemeral: true }); return; }

        // Pick which `count` instances to actually sacrifice: the SAME
        // country as `base`, never a favorite, cheapest (lowest worth)
        // first — so if some of your duplicates are shiny or event-tagged
        // you keep the best ones and only spend the plain copies.
        const candidates = list.filter((i) => i.name === base.name && !i.favorite).sort((a, b) => flagValue(a) - flagValue(b));
        if (candidates.length < count) {
          await interaction.reply({ content: `You only have **${candidates.length}** non-favorited **${base.name}**${candidates.length === 1 ? '' : 's'} — need **${count}** to redeem. Lower \`count\` or catch/trade for more.`, ephemeral: true });
          return;
        }
        const spent = candidates.slice(0, count);
        const spentIds = new Set(spent.map((i) => i.id));
        const spentValue = spent.reduce((sum, i) => sum + flagValue(i), 0);
        for (let i = list.length - 1; i >= 0; i -= 1) { if (spentIds.has(list[i].id)) list.splice(i, 1); }

        // What you get back — a "trading place" rate, not a random freebie:
        // a running event gets first crack at supplying the reward (rare,
        // same odds as a normal spawn pulling from it), otherwise you move
        // exactly one rarity tier up from what you spent; if you were
        // already at the top of the normal ladder, the payout is a
        // guaranteed historical flag instead, since there's nowhere higher
        // to go on the normal side.
        const baseTier = rarityTierFor(base.code);
        const tierIdx = RARITY_TIERS.findIndex((t) => t.name === baseTier.name);
        const active = data.flagActiveEvent;
        let rewardCountry;
        let fromEvent = null;
        if (isEventLive(active) && Math.random() < 0.35) {
          const tmpl = data.flagEvents[active.name];
          const pool = tmpl.names.length ? tmpl.names.map((n) => findAnyFlagByName(n)).filter(Boolean) : COUNTRIES;
          if (pool.length) { rewardCountry = pool[Math.floor(Math.random() * pool.length)]; fromEvent = active.name; }
        }
        if (!rewardCountry) {
          if (tierIdx <= 0) {
            rewardCountry = HISTORICAL_FLAGS[Math.floor(Math.random() * HISTORICAL_FLAGS.length)];
          } else {
            const targetTier = RARITY_TIERS[tierIdx - 1];
            const pool = COUNTRIES.filter((c) => rarityTierFor(c.code).name === targetTier.name);
            rewardCountry = (pool.length ? pool : COUNTRIES)[Math.floor(Math.random() * (pool.length || COUNTRIES.length))];
          }
        }
        const special = Math.random() < 0.05; // a guaranteed upgrade gets a boosted shiny shot
        const instance = { id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, code: rewardCountry.code, name: rewardCountry.name, special, fromEvent, caughtAt: Date.now(), favorite: false };
        list.push(instance);
        const newlyUnlocked = checkAchievements(interaction.user.id);
        saveData(data);

        const rewardTier = rarityTierFor(instance.code);
        const rewardValue = flagValue(instance);
        const { rank, total } = tierRankFor(instance.code);
        const embed = new EmbedBuilder().setTitle('🔁 Redeemed!').setColor(special ? 0xf1c40f : 0x3498db)
          .setThumbnail(flagImageUrl(instance.code))
          .addFields(
            { name: 'Spent', value: `${count}x **${base.name}** (worth ${spentValue} total)`, inline: false },
            { name: 'Received', value: `${special ? '✨ ' : ''}${rewardTier.emoji} **${instance.name}**${fromEvent ? ` 📅 (${fromEvent} event!)` : ''}`, inline: false },
            { name: 'Rarity', value: `${rewardTier.name} — T${rank}/T${total}`, inline: true },
            { name: 'Worth', value: `${rewardValue}`, inline: true },
          );
        await interaction.reply({ embeds: [embed] });
        if (newlyUnlocked.length) await interaction.followUp({ embeds: [achievementUnlockEmbed(interaction.user, newlyUnlocked)] }).catch(() => {});
        return;
      }
    }

    if (name === 'trade') {
      const sub = interaction.options.getSubcommand();
      const guild = interaction.guild;

      if (sub === 'start') {
        const target = interaction.options.getUser('user');
        if (target.id === interaction.user.id) { await interaction.reply({ content: "You can't trade with yourself.", ephemeral: true }); return; }
        if (target.bot) { await interaction.reply({ content: "Bots can't trade.", ephemeral: true }); return; }
        if (data.flagBlocked[target.id]?.includes(interaction.user.id) || data.flagBlocked[interaction.user.id]?.includes(target.id)) {
          await interaction.reply({ content: "One of you has blocked the other — can't trade.", ephemeral: true }); return;
        }
        if (findActiveTradeKeyForUser(guild.id, interaction.user.id)) { await interaction.reply({ content: "You're already in a trade — finish it or `/trade cancel` first.", ephemeral: true }); return; }
        if (findActiveTradeKeyForUser(guild.id, target.id)) { await interaction.reply({ content: `**${target.username}** is already in a trade.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
        const key = tradeKey(guild.id, interaction.user.id, target.id);
        const session = { guildId: guild.id, userA: interaction.user.id, userB: target.id, itemsA: [], itemsB: [], lockedA: false, lockedB: false, messageId: null, channelId: interaction.channelId };
        activeTrades.set(key, session);
        const reply = await interaction.reply({ content: `🔄 Trade started between <@${interaction.user.id}> and <@${target.id}>! Use \`/trade add\` to offer flags, then both lock in.`, embeds: [tradeEmbed(session)], components: [tradeButtonsRow()], fetchReply: true, allowedMentions: { parse: [] } });
        session.messageId = reply.id;

        const collector = reply.createMessageComponentCollector({ time: 10 * 60 * 1000 });
        collector.on('collect', (btn) => {
          (async () => {
            try {
              const s = activeTrades.get(key);
              if (!s) { await btn.reply({ content: 'This trade has ended.', ephemeral: true }).catch(() => {}); return; }
              if (btn.user.id !== s.userA && btn.user.id !== s.userB) { await btn.reply({ content: "This isn't your trade.", ephemeral: true }).catch(() => {}); return; }
              if (btn.customId === 'ja_trade_cancel') {
                activeTrades.delete(key);
                await btn.update({ embeds: [tradeEmbed(s).setFooter({ text: `Cancelled by ${btn.user.username}` })], components: [] }).catch(() => {});
                collector.stop();
                return;
              }
              if (btn.customId === 'ja_trade_lock') {
                if (btn.user.id === s.userA) s.lockedA = true; else s.lockedB = true;
                if (s.lockedA && s.lockedB) {
                  // Finalize directly against the raw per-guild store — this
                  // collector callback runs outside handleInteraction's
                  // guildContext.run() wrapper (discord.js's own internal
                  // 'interactionCreate' listener invokes it fresh, not as a
                  // continuation of the original /trade start call), so the
                  // ALS-backed data.* accessors would resolve against
                  // '__global__' here instead of this guild.
                  const store = (data.guilds[s.guildId] ??= newGuildStore());
                  const listA = (store.flagCollections[s.userA] ??= []);
                  const listB = (store.flagCollections[s.userB] ??= []);
                  for (const inst of s.itemsA) { const i = listA.findIndex((x) => x.id === inst.id); if (i !== -1) listA.splice(i, 1); }
                  for (const inst of s.itemsB) { const i = listB.findIndex((x) => x.id === inst.id); if (i !== -1) listB.splice(i, 1); }
                  listA.push(...s.itemsB);
                  listB.push(...s.itemsA);
                  recordTradeHistory(s.guildId, s.userA, s.userB, s.itemsA.map((i) => i.name), s.itemsB.map((i) => i.name));
                  recordTradeHistory(s.guildId, s.userB, s.userA, s.itemsB.map((i) => i.name), s.itemsA.map((i) => i.name));
                  const newlyA = checkAchievementsForStore(store, s.userA);
                  const newlyB = checkAchievementsForStore(store, s.userB);
                  saveData(data);
                  activeTrades.delete(key);
                  await btn.update({ embeds: [tradeEmbed(s).setFooter({ text: '✅ Trade complete!' })], components: [] }).catch(() => {});
                  if (newlyA.length) await btn.followUp({ content: `<@${s.userA}>`, embeds: [achievementUnlockEmbed({ username: btn.guild.members.cache.get(s.userA)?.user?.username || 'Trader' }, newlyA)], allowedMentions: { users: [s.userA] } }).catch(() => {});
                  if (newlyB.length) await btn.followUp({ content: `<@${s.userB}>`, embeds: [achievementUnlockEmbed({ username: btn.guild.members.cache.get(s.userB)?.user?.username || 'Trader' }, newlyB)], allowedMentions: { users: [s.userB] } }).catch(() => {});
                  collector.stop();
                  return;
                }
                await btn.update({ embeds: [tradeEmbed(s)], components: [tradeButtonsRow()] }).catch(() => {});
              }
            } catch (err) { console.error('Trade collector error:', err); }
          })();
        });
        collector.on('end', () => { if (activeTrades.get(key) === session) activeTrades.delete(key); });
        return;
      }

      const key = findActiveTradeKeyForUser(guild.id, interaction.user.id);

      if (sub === 'cancel') {
        if (!key) { await interaction.reply({ content: "You're not in a trade.", ephemeral: true }); return; }
        activeTrades.delete(key);
        await interaction.reply({ content: '❌ Trade cancelled.' });
        return;
      }

      if (sub === 'add' || sub === 'remove') {
        if (!key) { await interaction.reply({ content: "You're not in a trade — start one with `/trade start`.", ephemeral: true }); return; }
        const session = activeTrades.get(key);
        const side = session.userA === interaction.user.id ? 'A' : 'B';
        if (session.lockedA || session.lockedB) { await interaction.reply({ content: "Someone already locked in — nothing can change now. `/trade cancel` to start over.", ephemeral: true }); return; }
        const flagId = interaction.options.getString('flag');
        const items = session[`items${side}`];
        if (sub === 'add') {
          const list = data.flagCollections[interaction.user.id] || [];
          const inst = list.find((i) => i.id === flagId);
          if (!inst) { await interaction.reply({ content: "Couldn't find that flag in your collection.", ephemeral: true }); return; }
          if (items.some((i) => i.id === flagId)) { await interaction.reply({ content: "That flag's already in the trade.", ephemeral: true }); return; }
          items.push(inst);
        } else {
          const idx = items.findIndex((i) => i.id === flagId);
          if (idx === -1) { await interaction.reply({ content: "That flag isn't in the trade.", ephemeral: true }); return; }
          items.splice(idx, 1);
        }
        session.lockedA = false; session.lockedB = false; // changing the offer un-locks both sides
        await updateTradeMessage(session);
        await interaction.reply({ content: `✅ ${sub === 'add' ? 'Added to' : 'Removed from'} the trade.`, ephemeral: true });
        return;
      }

      if (sub === 'history') {
        const other = interaction.options.getUser('user');
        const list = data.flagTradeHistory[interaction.user.id] || [];
        const filtered = other ? list.filter((t) => t.withUserId === other.id) : list;
        if (!filtered.length) { await interaction.reply({ content: 'No trade history yet.', ephemeral: true }); return; }
        const lines = filtered.slice(0, 15).map((t) => `<@${t.withUserId}>: gave ${t.gave.join(', ') || 'nothing'} → got ${t.got.join(', ') || 'nothing'} (<t:${Math.floor(t.at / 1000)}:R>)`);
        const embed = new EmbedBuilder().setTitle('📜 Trade history').setColor(0xe67e22).setDescription(lines.join('\n')).setFooter({ text: `${filtered.length} total trades` });
        await interaction.reply({ embeds: [embed], ephemeral: true, allowedMentions: { parse: [] } });
        return;
      }
    }

    if (name === 'collector') {
      const group = interaction.options.getSubcommandGroup(false);
      const sub = interaction.options.getSubcommand();

      if (!group && sub === 'settings') {
        const pub = interaction.options.getBoolean('public');
        if (pub) delete data.flagPrivate[interaction.user.id]; else data.flagPrivate[interaction.user.id] = true;
        saveData(data);
        await interaction.reply({ content: `✅ Your collection is now **${pub ? 'public' : 'private'}**.`, ephemeral: true });
        return;
      }

      if (!group && sub === 'info') {
        const list = data.flagCollections[interaction.user.id] || [];
        const unique = new Set(list.map((i) => i.name)).size;
        const friends = data.flagFriends[interaction.user.id] || [];
        const blocked = data.flagBlocked[interaction.user.id] || [];
        const embed = new EmbedBuilder().setTitle(`👤 ${interaction.user.username}'s FlagsDex profile`).setColor(0x3498db).addFields(
          { name: 'Flags caught', value: `${list.length} (${unique} unique)`, inline: true },
          { name: 'Shiny', value: `${list.filter((i) => i.special).length}`, inline: true },
          { name: 'Visibility', value: data.flagPrivate[interaction.user.id] ? '🔒 Private' : '🌐 Public', inline: true },
          { name: 'Friends', value: `${friends.length}`, inline: true },
          { name: 'Blocked', value: `${blocked.length}`, inline: true },
        );
        await interaction.reply({ embeds: [embed], ephemeral: true });
        return;
      }

      if (group === 'friend') {
        const list = (data.flagFriends[interaction.user.id] ??= []);
        if (sub === 'add') {
          const target = interaction.options.getUser('user');
          if (target.id === interaction.user.id) { await interaction.reply({ content: "You can't friend yourself.", ephemeral: true }); return; }
          if (list.includes(target.id)) { await interaction.reply({ content: `**${target.username}** is already your friend.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
          list.push(target.id);
          saveData(data);
          await interaction.reply({ content: `✅ Added **${target.username}** as a friend — they can view your collection even if it's private.`, ephemeral: true, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'remove') {
          const target = interaction.options.getUser('user');
          const idx = list.indexOf(target.id);
          if (idx === -1) { await interaction.reply({ content: `**${target.username}** isn't on your friends list.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
          list.splice(idx, 1);
          saveData(data);
          await interaction.reply({ content: `✅ Removed **${target.username}** from your friends.`, ephemeral: true, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'list') {
          await interaction.reply({ content: list.length ? `Your friends: ${list.map((id) => `<@${id}>`).join(', ')}` : "You haven't added any friends yet.", ephemeral: true, allowedMentions: { parse: [] } });
          return;
        }
      }

      if (group === 'block') {
        const list = (data.flagBlocked[interaction.user.id] ??= []);
        if (sub === 'add') {
          const target = interaction.options.getUser('user');
          if (target.id === interaction.user.id) { await interaction.reply({ content: "You can't block yourself.", ephemeral: true }); return; }
          if (list.includes(target.id)) { await interaction.reply({ content: `**${target.username}** is already blocked.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
          list.push(target.id);
          saveData(data);
          await interaction.reply({ content: `🚫 Blocked **${target.username}** — they can no longer give you flags or trade with you.`, ephemeral: true, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'remove') {
          const target = interaction.options.getUser('user');
          const idx = list.indexOf(target.id);
          if (idx === -1) { await interaction.reply({ content: `**${target.username}** isn't blocked.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
          list.splice(idx, 1);
          saveData(data);
          await interaction.reply({ content: `✅ Unblocked **${target.username}**.`, ephemeral: true, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'list') {
          await interaction.reply({ content: list.length ? `Blocked: ${list.map((id) => `<@${id}>`).join(', ')}` : "You haven't blocked anyone.", ephemeral: true, allowedMentions: { parse: [] } });
          return;
        }
      }
    }

    if (name === 'flagsconfig') {
      if (!interaction.member.permissions.has(PermissionsBitField.Flags.Administrator)) { await interaction.reply({ content: '🟥 Admins only.', ephemeral: true }); return; }
      const sub = interaction.options.getSubcommand();
      const cfg = data.flagConfig;

      if (sub === 'channel') {
        const channel = interaction.options.getChannel('channel');
        if (!channel.isTextBased?.()) { await interaction.reply({ content: 'Pick a text channel.', ephemeral: true }); return; }
        cfg.channelId = channel.id;
        saveData(data);
        await interaction.reply({ content: `✅ Flags will now spawn in <#${channel.id}>.` });
        return;
      }
      if (sub === 'enabled') {
        const on = interaction.options.getBoolean('on');
        if (on && !cfg.channelId) { await interaction.reply({ content: 'Set a spawn channel first with `/flagsconfig channel`.', ephemeral: true }); return; }
        cfg.enabled = on;
        // Spawn almost immediately when switching on (next scheduler tick,
        // within 20s) instead of making the first one wait a full
        // minMinutes-maxMinutes window — otherwise turning it on looks
        // like nothing happened for up to 15 minutes.
        if (on) getFlagRuntime(interaction.guild.id).nextSpawnAt = Date.now();
        saveData(data);
        await interaction.reply({ content: `✅ FlagsDex spawning is now **${on ? 'ON — first flag should appear within 20 seconds' : 'OFF'}**.` });
        return;
      }
      if (sub === 'tips') {
        cfg.tips = interaction.options.getBoolean('on');
        saveData(data);
        await interaction.reply({ content: `✅ Catch tips are now **${cfg.tips ? 'ON' : 'OFF'}**.` });
        return;
      }
      if (sub === 'status') {
        const embed = new EmbedBuilder().setTitle('⚙️ FlagsDex configuration').setColor(0x3498db).addFields(
          { name: 'Enabled', value: cfg.enabled ? '✅ Yes' : '❌ No', inline: true },
          { name: 'Channel', value: cfg.channelId ? `<#${cfg.channelId}>` : '_not set_', inline: true },
          { name: 'Tips', value: cfg.tips ? 'On' : 'Off', inline: true },
          { name: 'Lockdown', value: cfg.lockdown ? '🔒 Yes' : 'No', inline: true },
          { name: 'Spawn interval', value: `${cfg.minMinutes}-${cfg.maxMinutes} minutes`, inline: true },
        );
        await interaction.reply({ embeds: [embed] });
        return;
      }
    }

    if (name === 'flagsadmin') {
      if (!interaction.member.permissions.has(PermissionsBitField.Flags.Administrator)) { await interaction.reply({ content: '🟥 Admins only.', ephemeral: true }); return; }
      const group = interaction.options.getSubcommandGroup(false);
      const sub = interaction.options.getSubcommand();
      const guild = interaction.guild;

      if (group === 'event') {
        if (sub === 'create') {
          const evName = interaction.options.getString('name').trim();
          const flagsRaw = interaction.options.getString('flags');
          const chance = interaction.options.getInteger('chance') ?? 15;
          const flavor = interaction.options.getString('flavor') || null;
          // Leaving `flags` blank makes a wildcard event — "the event
          // command can be on any ball, not 100% one ball" — it can pull
          // ANY country when it fires, instead of one fixed list.
          if (!flagsRaw) {
            data.flagEvents[evName] = { names: [], chance, flavor };
            saveData(data);
            await interaction.reply({ content: `✅ Saved wildcard event **${evName}** — 🎲 any flag can come from it (**${chance}%** chance each spawn, while active)${flavor ? `\n_${flavor}_` : ''}. It's reusable — start it again anytime with \`/flagsadmin event start\`.` });
            return;
          }
          const requestedNames = flagsRaw.split(',').map((s) => s.trim()).filter(Boolean);
          const resolved = requestedNames.map((n) => findAnyFlagByName(n)).filter(Boolean);
          if (!resolved.length) { await interaction.reply({ content: "None of those matched a country or historical flag name — check the spelling.", ephemeral: true }); return; }
          data.flagEvents[evName] = { names: resolved.map((c) => c.name), chance, flavor };
          saveData(data);
          await interaction.reply({ content: `✅ Saved event **${evName}** with ${resolved.length} flag(s) (**${chance}%** chance to spawn one each time, while active)${flavor ? `\n_${flavor}_` : ''}. It's reusable — start it again anytime with \`/flagsadmin event start\`.` });
          return;
        }
        if (sub === 'start') {
          const evName = interaction.options.getString('name');
          const tmpl = data.flagEvents[evName];
          if (!tmpl) { await interaction.reply({ content: `No saved event called "${evName}". Create one first with \`/flagsadmin event create\`.`, ephemeral: true }); return; }
          if (data.flagActiveEvent) { await interaction.reply({ content: `**${data.flagActiveEvent.name}** is already running — stop it first with \`/flagsadmin event stop\`.`, ephemeral: true }); return; }
          const minutes = interaction.options.getInteger('minutes'); // omitted = run for as long as you want, until you stop it
          data.flagActiveEvent = { name: evName, until: minutes ? Date.now() + minutes * 60 * 1000 : null, startedAt: Date.now() };
          saveData(data);
          const lengthText = minutes ? `for the next **${minutes} minutes**` : 'with **no time limit** — it\'ll keep going until you `/flagsadmin event stop` it';
          await interaction.reply({ content: `🎉 Event **${evName}** is active ${lengthText} — each spawn has a **${tmpl.chance}%** chance of pulling from it instead of the normal pool.` });
          return;
        }
        if (sub === 'stop') {
          if (!data.flagActiveEvent) { await interaction.reply({ content: 'No event is active here.', ephemeral: true }); return; }
          const was = data.flagActiveEvent.name;
          endActiveEvent(interaction.guild, 'manual');
          await interaction.reply({ content: `🛑 Stopped the **${was}** event. It's saved in \`/flagsadmin event history\` — start it again anytime with \`/flagsadmin event start\`.` });
          return;
        }
        if (sub === 'list') {
          const names = Object.keys(data.flagEvents);
          if (!names.length) { await interaction.reply({ content: 'No saved event templates yet — make one with `/flagsadmin event create`.', ephemeral: true }); return; }
          const active = data.flagActiveEvent;
          const lines = names.map((n) => {
            const t = data.flagEvents[n];
            const live = active && active.name === n && isEventLive(active);
            const liveText = !live ? '' : active.until === null ? ' (active, no time limit)' : ` (active, ends <t:${Math.floor(active.until / 1000)}:R>)`;
            return `${live ? '🟢' : '⚪'} **${n}** — ${t.names.length ? `${t.names.length} flag(s)` : '🎲 any flag'}, ${t.chance}% chance${liveText}`;
          });
          await interaction.reply({ content: lines.join('\n') });
          return;
        }
        if (sub === 'history') {
          const history = data.flagEventHistory || [];
          if (!history.length) { await interaction.reply({ content: 'No events have run here yet.', ephemeral: true }); return; }
          const lines = history.slice(0, 15).map((h) => {
            const stillExists = !!data.flagEvents[h.name];
            return `**${h.name}**${stillExists ? '' : ' _(template deleted)_'} — ran <t:${Math.floor(h.startedAt / 1000)}:R>, ended <t:${Math.floor(h.endedAt / 1000)}:R>`;
          });
          await interaction.reply({ content: `${lines.join('\n')}\n\nReady to reuse — \`/flagsadmin event start <name>\`.` });
          return;
        }
        if (sub === 'delete') {
          const evName = interaction.options.getString('name');
          if (!data.flagEvents[evName]) { await interaction.reply({ content: `No saved event called "${evName}".`, ephemeral: true }); return; }
          delete data.flagEvents[evName];
          if (data.flagActiveEvent?.name === evName) data.flagActiveEvent = null;
          saveData(data);
          await interaction.reply({ content: `🗑️ Deleted event **${evName}**.` });
          return;
        }
      }

      if (group === 'luck') {
        if (sub === 'set') {
          const multiplier = interaction.options.getInteger('multiplier');
          const minutes = interaction.options.getInteger('minutes'); // omitted = indefinite, same convention as events
          data.flagLuck = { multiplier, until: minutes ? Date.now() + minutes * 60 * 1000 : null, startedAt: Date.now() };
          saveData(data);
          const lengthText = minutes ? `for the next **${minutes} minutes**` : 'with **no time limit** — turn it off anytime with `/flagsadmin luck off`';
          await interaction.reply({ content: `🍀 **${multiplier}x Luck** is active ${lengthText} — rarer flags are now noticeably more likely to spawn.` });
          return;
        }
        if (sub === 'off') {
          if (!data.flagLuck) { await interaction.reply({ content: 'No Luck boost is active here.', ephemeral: true }); return; }
          const was = data.flagLuck.multiplier;
          data.flagLuck = null;
          saveData(data);
          await interaction.reply({ content: `🛑 Turned off the **${was}x Luck** boost.` });
          return;
        }
        if (sub === 'status') {
          const luck = data.flagLuck;
          if (!luck || currentLuckMultiplier() === 1) { await interaction.reply({ content: 'No Luck boost is active here.', ephemeral: true }); return; }
          const lengthText = luck.until === null ? 'no time limit' : `ends <t:${Math.floor(luck.until / 1000)}:R>`;
          await interaction.reply({ content: `🍀 **${luck.multiplier}x Luck** is active (${lengthText}).` });
          return;
        }
      }

      if (group === 'custom') {
        if (sub === 'create') {
          const flagName = interaction.options.getString('name').trim();
          const attachment = interaction.options.getAttachment('image');
          const urlOpt = interaction.options.getString('image_url');
          const imageUrl = attachment?.url || urlOpt;
          if (!imageUrl) { await interaction.reply({ content: 'Attach an image or give an `image_url` — need one or the other.', ephemeral: true }); return; }
          if (attachment && attachment.contentType && !attachment.contentType.startsWith('image/')) { await interaction.reply({ content: 'That attachment doesn\'t look like an image.', ephemeral: true }); return; }
          if (findAnyFlagByName(flagName)) { await interaction.reply({ content: `"${flagName}" already names a flag (built-in or custom) — pick a different name.`, ephemeral: true }); return; }
          const code = `custom:${flagName}`;
          data.flagCustom[code] = { name: flagName, code, imageUrl, addedBy: interaction.user.id, at: Date.now() };
          saveData(data);
          const embed = new EmbedBuilder().setTitle(`🎨 Custom flag created: ${flagName}`).setColor(0x9b59b6).setImage(imageUrl)
            .setDescription('It behaves like a historical flag — it won\'t spawn on its own, but you can force-spawn or give it anytime, add it to an event\'s flag list, and anyone can still catch, trade, redeem, favorite, etc. it like any other flag.');
          await interaction.reply({ embeds: [embed] });
          return;
        }
        if (sub === 'list') {
          const customs = Object.values(data.flagCustom);
          if (!customs.length) { await interaction.reply({ content: 'No custom flags yet — make one with `/flagsadmin custom create`.', ephemeral: true }); return; }
          const lines = customs.map((c) => `🎨 **${c.name}** — added by <@${c.addedBy}> <t:${Math.floor(c.at / 1000)}:R>`);
          await interaction.reply({ content: `**Custom flags (${customs.length}):**\n${lines.join('\n')}`, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'delete') {
          const flagName = interaction.options.getString('name').trim();
          const code = `custom:${flagName}`;
          if (!data.flagCustom[code]) { await interaction.reply({ content: `No custom flag called "${flagName}".`, ephemeral: true }); return; }
          delete data.flagCustom[code];
          saveData(data);
          await interaction.reply({ content: `🗑️ Deleted custom flag **${flagName}**. (Copies already caught are untouched, but it can no longer be force-spawned/given.)` });
          return;
        }
      }

      if (group === 'blacklist') {
        const target = interaction.options.getUser('user');
        if (sub === 'add') {
          const reason = interaction.options.getString('reason') || 'No reason given';
          data.flagBlacklist[target.id] = { reason, by: interaction.user.id, at: Date.now() };
          saveData(data);
          await interaction.reply({ content: `🚫 **${target.username}** is now blacklisted from FlagsDex here.`, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'remove') {
          if (!data.flagBlacklist[target.id]) { await interaction.reply({ content: `**${target.username}** isn't blacklisted.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
          delete data.flagBlacklist[target.id];
          saveData(data);
          await interaction.reply({ content: `✅ Un-blacklisted **${target.username}**.`, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'info') {
          const entry = data.flagBlacklist[target.id];
          await interaction.reply({ content: entry ? `**${target.username}** is blacklisted: "${entry.reason}" (by <@${entry.by}>, <t:${Math.floor(entry.at / 1000)}:R>)` : `**${target.username}** isn't blacklisted.`, ephemeral: true, allowedMentions: { parse: [] } });
          return;
        }
      }

      if (sub === 'spawn') {
        if (!data.flagConfig.channelId) { await interaction.reply({ content: 'Set a spawn channel first with `/flagsconfig channel`.', ephemeral: true }); return; }
        const countryName = interaction.options.getString('country');
        const eventName = interaction.options.getString('event');
        const specialOpt = interaction.options.getBoolean('special');
        const amount = interaction.options.getInteger('amount') || 1;
        let forced = null;
        let forcedEventTag = null;
        if (eventName) {
          // Reuse a saved event's pool/flavor for an on-demand spawn without
          // needing to formally `/flagsadmin event start` it first. Resolve
          // the name case/whitespace-insensitively — the autocomplete
          // dropdown always gives an exact match, but if it was typed by
          // hand instead, a stray space or different casing shouldn't make
          // a genuinely-saved event look like it doesn't exist.
          const realName = Object.keys(data.flagEvents).find((n) => n.toLowerCase() === eventName.trim().toLowerCase());
          const tmpl = realName ? data.flagEvents[realName] : null;
          if (!tmpl) { await interaction.reply({ content: `No saved event called "${eventName}". Check \`/flagsadmin event list\` for the exact saved name, or create one with \`/flagsadmin event create\`.`, ephemeral: true }); return; }
          const pool = tmpl.names.length ? tmpl.names.map((n) => findAnyFlagByName(n)).filter(Boolean) : COUNTRIES;
          if (!pool.length) { await interaction.reply({ content: `Event **${realName}** has no valid flags to pull from.`, ephemeral: true }); return; }
          forced = countryName ? findAnyFlagByName(countryName) : pool[Math.floor(Math.random() * pool.length)];
          if (!forced) { await interaction.reply({ content: `Couldn't find a country or historical flag named "${countryName}".`, ephemeral: true }); return; }
          forcedEventTag = realName;
        } else if (countryName) {
          forced = findAnyFlagByName(countryName);
          if (!forced) { await interaction.reply({ content: `Couldn't find a country or historical flag named "${countryName}".`, ephemeral: true }); return; }
        }
        if (forced && forcedEventTag) forced = { ...forced, fromEvent: forcedEventTag };
        const label = forced ? `**${forced.name}**${forced.historical ? ' 🏺 (historical)' : ''}${forced.prismatic ? ' 🌈 (prismatic)' : ''}${forcedEventTag ? ` 📅 (${forcedEventTag})` : ''}` : 'a random flag';
        await interaction.reply({ content: `🌍 Force-spawning ${amount > 1 ? `**${amount}x** ` : ''}${label}${amount > 1 ? ' in a row' : ''}...`, ephemeral: true });
        for (let i = 0; i < amount; i += 1) {
          await spawnFlag(guild, data.flagConfig.channelId, forced, specialOpt === null ? undefined : specialOpt);
          if (i < amount - 1) await new Promise((r) => setTimeout(r, 1500)); // space out a spawn bomb so each one posts visibly, like real Ballsdex
        }
        notifyOwnersOfAdminSpawn(guild, interaction.user, label, amount).catch(() => {});
        return;
      }

      if (sub === 'give') {
        const target = interaction.options.getUser('user');
        const countryName = interaction.options.getString('country');
        const country = findAnyFlagByName(countryName);
        if (!country) { await interaction.reply({ content: `Couldn't find a country or historical flag named "${countryName}".`, ephemeral: true }); return; }
        const special = interaction.options.getBoolean('special') || false;
        const instance = { id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, code: country.code, name: country.name, special, caughtAt: Date.now(), favorite: false };
        (data.flagCollections[target.id] ??= []).push(instance);
        const newlyUnlocked = checkAchievements(target.id);
        saveData(data);
        await interaction.reply({ content: `✅ Gave **${target.username}** ${special ? '✨ ' : ''}**${country.name}**${country.historical ? ' 🏺' : ''}${country.prismatic ? ' 🌈' : ''}.`, allowedMentions: { parse: [] } });
        if (newlyUnlocked.length) await interaction.followUp({ content: `<@${target.id}>`, embeds: [achievementUnlockEmbed(target, newlyUnlocked)], allowedMentions: { users: [target.id] } }).catch(() => {});
        return;
      }

      if (sub === 'info' || sub === 'delete') {
        const target = interaction.options.getUser('user');
        const flagId = interaction.options.getString('flag');
        const list = data.flagCollections[target.id] || [];
        const idx = list.findIndex((i) => i.id === flagId);
        if (idx === -1) { await interaction.reply({ content: `Couldn't find that flag in **${target.username}**'s collection.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
        if (sub === 'info') {
          const inst = list[idx];
          const tier = rarityTierFor(inst.code);
          const { rank, total } = tierRankFor(inst.code);
          const stats = statsForInstance(inst);
          const ability = abilityForCode(inst.code);
          const embed = new EmbedBuilder().setTitle(`${inst.special ? '✨ ' : ''}${inst.easterEgg ? '🥚 ' : ''}${inst.name}`).setColor(inst.special ? 0xf1c40f : 0x3498db)
            .setThumbnail(flagImageUrl(inst.code)).addFields(
              { name: 'Owner', value: `<@${target.id}>`, inline: true },
              { name: 'Rarity', value: `${tier.emoji} ${tier.name} T${rank}/T${total} (worth ${flagValue(inst)})`, inline: true },
              { name: 'Caught', value: `<t:${Math.floor(inst.caughtAt / 1000)}:R>`, inline: true },
              { name: '❤️ HP / ⚔️ Attack', value: `${stats.hp} / ${stats.atk}`, inline: true },
              { name: `${ability.emoji} Ability`, value: `**${ability.name}** — ${ability.desc}`, inline: false },
              { name: 'From event', value: inst.fromEvent ? `📅 ${inst.fromEvent}` : (inst.easterEgg ? '🥚 Easter egg' : '—'), inline: true },
              { name: 'ID', value: `#${inst.id.slice(-5)}`, inline: true },
            );
          // Public on purpose — showing off a card is the point.
          await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
          return;
        }
        const [removed] = list.splice(idx, 1);
        saveData(data);
        await interaction.reply({ content: `🗑️ Deleted **${removed.name}** (#${removed.id.slice(-5)}) from **${target.username}**'s collection.`, allowedMentions: { parse: [] } });
        return;
      }

      if (sub === 'transfer') {
        const owner = interaction.options.getUser('user');
        const to = interaction.options.getUser('to');
        const flagId = interaction.options.getString('flag');
        const list = data.flagCollections[owner.id] || [];
        const idx = list.findIndex((i) => i.id === flagId);
        if (idx === -1) { await interaction.reply({ content: `Couldn't find that flag in **${owner.username}**'s collection.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
        const [inst] = list.splice(idx, 1);
        (data.flagCollections[to.id] ??= []).push(inst);
        saveData(data);
        await interaction.reply({ content: `✅ Moved **${inst.name}** from **${owner.username}** to **${to.username}**.`, allowedMentions: { parse: [] } });
        return;
      }

      if (sub === 'reset') {
        const target = interaction.options.getUser('user');
        const count = (data.flagCollections[target.id] || []).length;
        delete data.flagCollections[target.id];
        saveData(data);
        await interaction.reply({ content: `🗑️ Wiped **${target.username}**'s collection (${count} flags removed).`, allowedMentions: { parse: [] } });
        return;
      }

      if (sub === 'count') {
        const countryName = interaction.options.getString('country');
        const special = interaction.options.getBoolean('special');
        let total = 0;
        for (const uid of Object.keys(data.flagCollections)) {
          let list = data.flagCollections[uid] || [];
          if (countryName) list = list.filter((i) => i.name === countryName);
          if (special) list = list.filter((i) => i.special);
          total += list.length;
        }
        await interaction.reply({ content: `🌍 **${total}** flags caught server-wide${countryName ? ` (${countryName})` : ''}${special ? ' (shiny only)' : ''}.` });
        return;
      }

      if (sub === 'rarity') {
        const countryName = interaction.options.getString('country');
        const country = findAnyFlagByName(countryName);
        if (!country) { await interaction.reply({ content: `Couldn't find a country named "${countryName}".`, ephemeral: true }); return; }
        if (country.historical) { await interaction.reply({ content: "Historical flags don't spawn naturally — they're admin-only extras via `/flagsadmin spawn` or `/flagsadmin give`, so there's no rarity to set.", ephemeral: true }); return; }
        const weight = interaction.options.getInteger('weight');
        data.flagRarity[country.code] = weight;
        saveData(data);
        const tier = rarityTierFor(country.code);
        await interaction.reply({ content: `✅ **${country.name}** spawn weight set to **${weight}** (default is 10) — now ${tier.emoji} **${tier.name}**, worth **${tier.value}**. Lower weight = rarer = worth more.` });
        return;
      }

      if (sub === 'cooldown') {
        const min = interaction.options.getInteger('min');
        const max = interaction.options.getInteger('max');
        if (max < min) { await interaction.reply({ content: '`max` has to be ≥ `min`.', ephemeral: true }); return; }
        data.flagConfig.minMinutes = min;
        data.flagConfig.maxMinutes = max;
        getFlagRuntime(guild.id).nextSpawnAt = Date.now() + nextSpawnDelayMs(data.flagConfig); // re-roll the countdown under the new window
        saveData(data);
        await interaction.reply({ content: `✅ Flags now spawn every **${min}-${max}** minutes.` });
        return;
      }

      if (sub === 'lockdown') {
        data.flagConfig.lockdown = interaction.options.getBoolean('on');
        saveData(data);
        await interaction.reply({ content: `${data.flagConfig.lockdown ? '🔒 FlagsDex is now locked down' : '🔓 FlagsDex lockdown lifted'} in this server.` });
        return;
      }

      if (sub === 'status') {
        const totalCaught = Object.values(data.flagCollections).reduce((sum, l) => sum + l.length, 0);
        const totalPlayers = Object.keys(data.flagCollections).length;
        const blacklisted = Object.keys(data.flagBlacklist).length;
        const embed = new EmbedBuilder().setTitle('📊 Server-wide FlagsDex stats').setColor(0x2ecc71).addFields(
          { name: 'Total flags caught', value: `${totalCaught}`, inline: true },
          { name: 'Players', value: `${totalPlayers}`, inline: true },
          { name: 'Blacklisted', value: `${blacklisted}`, inline: true },
          { name: 'Lockdown', value: data.flagConfig.lockdown ? '🔒 Yes' : 'No', inline: true },
          { name: 'Spawn channel', value: data.flagConfig.channelId ? `<#${data.flagConfig.channelId}>` : '_not set_', inline: true },
        );
        await interaction.reply({ embeds: [embed] });
        return;
      }
    }

    if (name === 'flagsdex') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'about') {
        const embed = new EmbedBuilder().setTitle('🌍 FlagsDex').setColor(0x3498db)
          .setDescription(
            "Flags spawn on their own in the configured channel on a timer — hit the **Catch** button and type the country's name, or just type it in chat if Message Content is enabled.\n\n" +
            'Stuck? Hit **Hint** on the spawn for a clue.\n\n' +
            '**Player commands:** `/flags`, `/trade`, `/collector`, `/flagsdex achievements`\n' +
            '**Admin commands:** `/flagsconfig`, `/flagsadmin` (incl. `/flagsadmin event` for reusable, rare bonus-flag events)\n\n' +
            `There are **${COUNTRIES.length}** catchable countries, plus rare 🏺 historical flags admins can force-spawn or give, and a small chance any catch comes out ✨ shiny.\n` +
            `🌈 **Prismatic** flags (${PRISMATIC_FLAGS.length} of them) can spawn naturally too — but the odds are astronomically low (about **${(PRISMATIC_SPAWN_CHANCE * 100).toFixed(2)}%** per spawn).\n` +
            `🥚 Keep an eye out for **Easter egg** flags — they show up on their own every couple of hours and are worth double.\n` +
            "Every flag has its own flavor **special ability** — check `/flags info` on one to see it, shown publicly so everyone in the channel can admire your pull.\n" +
            `**${ACHIEVEMENTS.length}** achievements to unlock — check \`/flagsdex achievements\`.`
          );
        await interaction.reply({ embeds: [embed] });
        return;
      }
      if (sub === 'achievements') {
        const target = interaction.options.getUser('user') || interaction.user;
        const unlocked = new Set(data.flagAchievements[target.id] || []);
        const lines = ACHIEVEMENTS.map((a) => `${unlocked.has(a.id) ? '✅' : '🔒'} ${a.emoji} **${a.name}** — ${a.desc}`);
        const embed = new EmbedBuilder().setTitle(`🏆 ${target.username}'s Achievements (${unlocked.size}/${ACHIEVEMENTS.length})`).setColor(0xf1c40f)
          .setDescription(lines.join('\n'));
        await interaction.reply({ embeds: [embed] });
        return;
      }
      if (sub === 'rarities') {
        const groups = RARITY_TIERS.map((t) => ({ tier: t, names: [] }));
        for (const c of COUNTRIES) {
          const t = rarityTierFor(c.code);
          const g = groups.find((x) => x.tier === t);
          if (g) g.names.push(c.name);
        }
        const lines = [
          `🌈 **${PRISMATIC_TIER.name}** — worth **${PRISMATIC_TIER.value}**. ${PRISMATIC_FLAGS.length} flags: ${PRISMATIC_FLAGS.map((f) => f.name).join(', ')}. Can spawn naturally, but the odds are about **${(PRISMATIC_SPAWN_CHANCE * 100).toFixed(2)}%** per spawn — by far the rarest thing in the game.`,
          `🏺 **Mythic (Historical)** — worth **${HISTORICAL_TIER.value}**. ${HISTORICAL_FLAGS.length} flags, admin-only (never spawn naturally — see \`/flagsadmin spawn\`/\`give\`).`,
        ];
        for (const g of groups) {
          if (!g.names.length) continue;
          const shown = g.names.slice(0, 12).join(', ');
          lines.push(`${g.tier.emoji} **${g.tier.name}** — worth **${g.tier.value}**. ${g.names.length} flag(s): ${shown}${g.names.length > 12 ? `, +${g.names.length - 12} more` : ''}`);
        }
        const rankTotal = PRISMATIC_FLAGS.length + HISTORICAL_FLAGS.length + COUNTRIES.length;
        const embed = new EmbedBuilder().setTitle('🌍 FlagsDex rarity tiers — rarest to most common').setColor(0x9b59b6)
          .setDescription(`${lines.join('\n\n')}\n\nEvery flag also has its own numbered rank, **T1** (the single rarest) through **T${rankTotal}** (the single most common) — check \`/flags info\` on any of yours to see its exact rank, or \`/flagsdex ranking\` for the full ordered list.\n✨ Shiny triples a flag's worth, catching one during an event doubles it again, and 🥚 Easter eggs (which fire on their own every couple of hours) also double it.\n🔁 Got duplicates? \`/flags redeem\` trades some in for a rarer one.`);
        await interaction.reply({ embeds: [embed] });
        return;
      }
      if (sub === 'ranking') {
        // Every flag in the dex, in order from the single rarest (T1) to the
        // single most common (T<total>) — Prismatic first, then Mythic
        // (historical), then every real country by its spawn weight.
        const ranking = computeTierRanking();
        const perPage = 25;
        const totalPages = Math.ceil(ranking.length / perPage);
        const page = Math.min(Math.max(interaction.options.getInteger('page') || 1, 1), totalPages);
        const slice = ranking.slice((page - 1) * perPage, page * perPage);
        const lines = slice.map((code, i) => {
          const rank = (page - 1) * perPage + i + 1;
          const tier = rarityTierFor(code);
          const nm = nameForCode(code);
          const tag = code.startsWith('prism:') ? ' 🌈' : code.startsWith('hist:') ? ' 🏺' : '';
          return `**T${rank}.** ${tier.emoji} ${nm}${tag} — worth ${tier.value}`;
        });
        const embed = new EmbedBuilder().setTitle(`🌍 FlagsDex ranking — rarest to most common (page ${page}/${totalPages})`).setColor(0x9b59b6)
          .setDescription(lines.join('\n'))
          .setFooter({ text: `${ranking.length} flags total — use the page option to see more, e.g. /flagsdex ranking page:${Math.min(page + 1, totalPages)}` });
        await interaction.reply({ embeds: [embed] });
        return;
      }
    }

  } catch (err) {
    console.error(err);
    if (interaction.replied || interaction.deferred) await interaction.followUp({ content: 'Something went wrong.', ephemeral: true }).catch(() => {});
    else await interaction.reply({ content: 'Something went wrong.', ephemeral: true }).catch(() => {});
  }
});
client.on('interactionCreate', handleInteraction);
client.on('messageCreate', (message) => {
  guildContext.run({ guildId: message.guildId || null }, async () => {
    try { await handleFlagMessage(message); } catch (err) { console.error('FlagsDex message handler error:', err); }
  });
});

(async () => {
  // Pull the latest saved data from cloud storage (if configured) before
  // logging in, so the bot never comes online with stale/empty data after
  // a redeploy wipes the local disk.
  await pullRemoteData();
  // Merge into the existing object in place (rather than rebinding `data`
  // to a brand-new object) so there's no window, however small, where some
  // other in-flight code could be holding a reference to the pre-merge
  // object. Nothing should run before login() anyway, but this costs
  // nothing and removes the risk entirely.
  Object.assign(data, loadData());
  saveData(data); // first cloud save at startup, so problems (wrong token etc.) show in the logs right away
  if (!process.env.BOT_TOKEN) console.error('BOT_TOKEN is missing! Add it in Render > Environment.');
  console.log('Logging in to Discord...');
  const loginWatch = setTimeout(() => console.error('Still not logged in after 45s — Discord is not answering (token wrong, or this Render IP is temporarily rate-limited). Wait a few minutes and redeploy.'), 45000);
  client.once('ready', () => clearTimeout(loginWatch));
  client.on('error', (e) => console.error('Discord client error:', e));
  client.login(process.env.BOT_TOKEN).catch((e) => console.error('LOGIN FAILED:', e && e.message ? e.message : e));
})();
