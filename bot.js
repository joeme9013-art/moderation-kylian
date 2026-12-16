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

// ============================================================
// GOAL / SAVE GIFS — shown on the commentary embed for that event
// ============================================================
const GOAL_GIFS = [
  'https://media.giphy.com/media/lD76yTC5zxZPG/giphy.gif',
  'https://media.giphy.com/media/xUPGcyjuFraskbBUQ8/giphy.gif',
  'https://media.giphy.com/media/3o7TKUM3IgJBX2as9O/giphy.gif',
  'https://media.giphy.com/media/l0MYt5jPR6QX5pnqM/giphy.gif',
];
const SAVE_GIFS = [
  'https://media.giphy.com/media/3o6Zt6ML6BklcajjsA/giphy.gif',
  'https://media.giphy.com/media/xT9IgG50Fb7Mi0prBC/giphy.gif',
  'https://media.giphy.com/media/l0MYGB1LuZ3n7dRnO/giphy.gif',
];
function randomGif(list) { return list[Math.floor(Math.random() * list.length)]; }

// ============================================================
// DERBIES — special rivalry names shown instead of "Friendly Match"
// when these two country codes face off
// ============================================================
const DERBIES = {
  'es|mx': 'Battle of the Latins 🇪🇸🇲🇽',
  'fr|de': 'France vs Germany — European Rivalry 🇫🇷🇩🇪',
  'ar|br': 'Superclásico de las Américas 🇦🇷🇧🇷',
  'gb-eng|fr': 'Cross-Channel Clash 🏴󠁧󠁢󠁥󠁮󠁧󠁿🇫🇷',
  'de|nl': 'Der Klassiker 🇩🇪🇳🇱',
  'pt|es': 'Iberian Derby 🇵🇹🇪🇸',
};
function getDerbyName(codeA, codeB) {
  return DERBIES[`${codeA}|${codeB}`] || DERBIES[`${codeB}|${codeA}`] || null;
}

// Per-channel cooldown so people can't chain matches back to back
const matchCooldowns = new Map(); // channelId -> timestamp match ended
const MATCH_COOLDOWN_MS = 30 * 1000;

function recordGoal(playerName) {
  data.playerGoals[playerName] = (data.playerGoals[playerName] || 0) + 1;
}

const DATA_FILE = process.env.RAILWAY_VOLUME_MOUNT_PATH
  ? `${process.env.RAILWAY_VOLUME_MOUNT_PATH}/data.json`
  : './data.json';

// ============================================================
// SEPARATE DATA PER SERVER — every Discord server gets its own completely
// independent copy of: teams/countries, coins, squads & free agents, boosts,
// city teams, goal stats, awards and the world ranking. A country claimed in
// one server is never claimed in another, and nothing leaks between them.
//
// The rest of the code just reads `data.teams`, `data.coins`, ... — those are
// accessors that resolve to the server the current command is running in
// (AsyncLocalStorage keeps that straight even across the minutes-long
// awaits inside a match or tournament, with many servers active at once).
// Real storage lives in data.guilds[guildId]. Tournaments were already keyed
// by server. Outside a server (DMs, startup, tests) a '__global__' store is used.
// ============================================================
const { AsyncLocalStorage } = require('async_hooks');
const guildContext = new AsyncLocalStorage();
const GUILD_KEYS = [
  'teams', 'coins', 'lastDaily', 'boosts', 'players', 'cityTeams', 'playerGoals', 'awards', 'liveRanking', 'rankProtectionSaves', 'starPlayersSeeded', 'detentions',
  'jobs', 'jobQuestions', 'jobApplicationsChannelId', 'vacationLogChannelId', 'employees',
  'flagConfig', 'flagCollections', 'flagBlacklist', 'flagFriends', 'flagBlocked', 'flagTradeHistory', 'flagRarity', 'flagPrivate', 'flagAchievements', 'flagGivenCount',
  'flagEvents', 'flagActiveEvent', 'flagEventHistory', 'flagLuck', 'flagCustom',
];
function newGuildStore() {
  return {
    teams: {}, coins: {}, lastDaily: {}, boosts: {}, players: {}, cityTeams: {}, playerGoals: {}, starPlayersSeeded: false, detentions: {},
    jobs: {}, // roleId -> { name, pay }
    jobQuestions: [], // [{ id, label, type: 'paragraph'|'choice'|'button', options?: string[] }] in order
    jobApplicationsChannelId: null,
    vacationLogChannelId: null,
    employees: {}, // userId -> { roleId, bossId, hiredAt }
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
// One-time carry-over for people who played before servers were separated:
// the first time a player uses the bot in a server, their old team, coins,
// boosts and squad are copied in (each server gets its own independent copy).
function carryOverLegacyData(guildId, userId) {
  const legacy = data.legacy;
  if (!guildId || !legacy?.teams?.[userId]) return;
  const store = (data.guilds[guildId] ??= newGuildStore());
  store.carried ??= {};
  if (store.carried[userId] || store.teams[userId]) { store.carried[userId] = true; return; }
  store.carried[userId] = true;
  const old = legacy.teams[userId];
  // If someone else in this server already holds that country, the newcomer
  // keeps their coins/boosts but has to pick a country again with /team set.
  const conflict = Object.entries(store.teams).some(([uid, t]) => uid !== userId && t.code === old.code);
  const squad = [];
  for (const pid of conflict ? [] : (old.squad || [])) {
    const op = legacy.players?.[pid];
    if (!op) continue;
    const nid = makePlayerId(op.name);
    store.players[nid] = { ...op, id: nid, ownerId: userId };
    squad.push(nid);
  }
  if (!conflict) store.teams[userId] = { ...old, squad };
  if (legacy.coins?.[userId] !== undefined) store.coins[userId] = legacy.coins[userId];
  if (legacy.lastDaily?.[userId] !== undefined) store.lastDaily[userId] = legacy.lastDaily[userId];
  if (legacy.boosts?.[userId]) store.boosts[userId] = JSON.parse(JSON.stringify(legacy.boosts[userId]));
  if (legacy.cityTeams?.[userId]) store.cityTeams[userId] = JSON.parse(JSON.stringify(legacy.cityTeams[userId]));
  saveData(data);
}

function loadData() {
  // FOUND BUG: when DATA_FILE doesn't exist yet (a brand-new deploy — which
  // is EVERY Render free-tier redeploy until the Upstash backup catches up,
  // or the very first deploy ever), this used to return a bare object with
  // no `playerGoals` key at all. The very first goal scored in ANY match
  // afterward (recordGoal -> data.playerGoals[name] = ...) then threw
  // "Cannot read properties of undefined", which is exactly the kind of
  // error playMatch/playMatchQuick's try/catch was converting into a
  // "glitch — coin flip" result on effectively every match. Fixed by
  // always starting from one fully-defaulted shape and merging whatever
  // was actually on disk on top of it, so no field is ever missing
  // regardless of whether the file existed.
  const raw = fs.existsSync(DATA_FILE) ? JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) : {};
  const p = { guilds: raw.guilds || {}, tournaments: raw.tournaments || {} };
  // Data saved before servers were separated was one big shared pool. Keep it
  // as `legacy` so each player's team/coins/squad can be copied into every
  // server they use (see carryOverLegacyData) — nothing is lost.
  if (raw.legacy) p.legacy = raw.legacy;
  else if (raw.teams || raw.coins || raw.players) {
    p.legacy = {};
    for (const k of GUILD_KEYS) if (raw[k] !== undefined) p.legacy[k] = raw[k];
  }
  // Every server store always has the full default shape (no missing keys —
  // see the playerGoals crash note above).
  for (const gid of Object.keys(p.guilds)) p.guilds[gid] = { ...newGuildStore(), ...p.guilds[gid] };
  // Tournaments are per-server (data.tournaments[guildId]). Any old single
  // global tournament is dropped on first load.
  if (raw.tournament !== undefined) delete p.tournament;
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

function getTournament(guildId) { return data.tournaments[guildId] || null; }
function setTournament(guildId, t) { if (t === null) delete data.tournaments[guildId]; else data.tournaments[guildId] = t; }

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

// ============================================================
// CLUBS — the top 5 European leagues plus a couple of smaller ones, so
// /team set isn't limited to national teams. Club codes are always
// prefixed "c-" so they can never collide with a country code, and clubs
// don't have a default real-roster squad — they get an auto-generated XI
// the same way an unlisted country does (see getDefaultSquad).
// ============================================================
const CLUBS = [
  { name: "Arsenal", code: "c-arsenal", league: "Premier League" },
  { name: "Aston Villa", code: "c-aston-villa", league: "Premier League" },
  { name: "Bournemouth", code: "c-bournemouth", league: "Premier League" },
  { name: "Brentford", code: "c-brentford", league: "Premier League" },
  { name: "Brighton", code: "c-brighton", league: "Premier League" },
  { name: "Chelsea", code: "c-chelsea", league: "Premier League" },
  { name: "Crystal Palace", code: "c-crystal-palace", league: "Premier League" },
  { name: "Everton", code: "c-everton", league: "Premier League" },
  { name: "Fulham", code: "c-fulham", league: "Premier League" },
  { name: "Ipswich Town", code: "c-ipswich-town", league: "Premier League" },
  { name: "Leicester City", code: "c-leicester-city", league: "Premier League" },
  { name: "Liverpool", code: "c-liverpool", league: "Premier League" },
  { name: "Manchester City", code: "c-manchester-city", league: "Premier League" },
  { name: "Manchester United", code: "c-manchester-united", league: "Premier League" },
  { name: "Newcastle United", code: "c-newcastle-united", league: "Premier League" },
  { name: "Nottingham Forest", code: "c-nottingham-forest", league: "Premier League" },
  { name: "Southampton", code: "c-southampton", league: "Premier League" },
  { name: "Tottenham Hotspur", code: "c-tottenham-hotspur", league: "Premier League" },
  { name: "West Ham United", code: "c-west-ham-united", league: "Premier League" },
  { name: "Wolverhampton Wanderers", code: "c-wolverhampton-wanderers", league: "Premier League" },
  { name: "Real Madrid", code: "c-real-madrid", league: "La Liga" },
  { name: "Barcelona", code: "c-barcelona", league: "La Liga" },
  { name: "Atletico Madrid", code: "c-atletico-madrid", league: "La Liga" },
  { name: "Athletic Bilbao", code: "c-athletic-bilbao", league: "La Liga" },
  { name: "Real Sociedad", code: "c-real-sociedad", league: "La Liga" },
  { name: "Real Betis", code: "c-real-betis", league: "La Liga" },
  { name: "Villarreal", code: "c-villarreal", league: "La Liga" },
  { name: "Valencia", code: "c-valencia", league: "La Liga" },
  { name: "Sevilla", code: "c-sevilla", league: "La Liga" },
  { name: "Girona", code: "c-girona", league: "La Liga" },
  { name: "Celta Vigo", code: "c-celta-vigo", league: "La Liga" },
  { name: "Osasuna", code: "c-osasuna", league: "La Liga" },
  { name: "Getafe", code: "c-getafe", league: "La Liga" },
  { name: "Mallorca", code: "c-mallorca", league: "La Liga" },
  { name: "Rayo Vallecano", code: "c-rayo-vallecano", league: "La Liga" },
  { name: "Las Palmas", code: "c-las-palmas", league: "La Liga" },
  { name: "Alaves", code: "c-alaves", league: "La Liga" },
  { name: "Espanyol", code: "c-espanyol", league: "La Liga" },
  { name: "Leganes", code: "c-leganes", league: "La Liga" },
  { name: "Valladolid", code: "c-valladolid", league: "La Liga" },
  { name: "Juventus", code: "c-juventus", league: "Serie A" },
  { name: "Inter Milan", code: "c-inter-milan", league: "Serie A" },
  { name: "AC Milan", code: "c-ac-milan", league: "Serie A" },
  { name: "Napoli", code: "c-napoli", league: "Serie A" },
  { name: "Roma", code: "c-roma", league: "Serie A" },
  { name: "Lazio", code: "c-lazio", league: "Serie A" },
  { name: "Atalanta", code: "c-atalanta", league: "Serie A" },
  { name: "Fiorentina", code: "c-fiorentina", league: "Serie A" },
  { name: "Bologna", code: "c-bologna", league: "Serie A" },
  { name: "Torino", code: "c-torino", league: "Serie A" },
  { name: "Udinese", code: "c-udinese", league: "Serie A" },
  { name: "Genoa", code: "c-genoa", league: "Serie A" },
  { name: "Cagliari", code: "c-cagliari", league: "Serie A" },
  { name: "Verona", code: "c-verona", league: "Serie A" },
  { name: "Lecce", code: "c-lecce", league: "Serie A" },
  { name: "Parma", code: "c-parma", league: "Serie A" },
  { name: "Como", code: "c-como", league: "Serie A" },
  { name: "Venezia", code: "c-venezia", league: "Serie A" },
  { name: "Empoli", code: "c-empoli", league: "Serie A" },
  { name: "Monza", code: "c-monza", league: "Serie A" },
  { name: "Bayern Munich", code: "c-bayern-munich", league: "Bundesliga" },
  { name: "Borussia Dortmund", code: "c-borussia-dortmund", league: "Bundesliga" },
  { name: "RB Leipzig", code: "c-rb-leipzig", league: "Bundesliga" },
  { name: "Bayer Leverkusen", code: "c-bayer-leverkusen", league: "Bundesliga" },
  { name: "Eintracht Frankfurt", code: "c-eintracht-frankfurt", league: "Bundesliga" },
  { name: "VfB Stuttgart", code: "c-vfb-stuttgart", league: "Bundesliga" },
  { name: "Borussia Monchengladbach", code: "c-borussia-monchengladbach", league: "Bundesliga" },
  { name: "Wolfsburg", code: "c-wolfsburg", league: "Bundesliga" },
  { name: "Freiburg", code: "c-freiburg", league: "Bundesliga" },
  { name: "Union Berlin", code: "c-union-berlin", league: "Bundesliga" },
  { name: "Mainz", code: "c-mainz", league: "Bundesliga" },
  { name: "Werder Bremen", code: "c-werder-bremen", league: "Bundesliga" },
  { name: "Augsburg", code: "c-augsburg", league: "Bundesliga" },
  { name: "Hoffenheim", code: "c-hoffenheim", league: "Bundesliga" },
  { name: "Heidenheim", code: "c-heidenheim", league: "Bundesliga" },
  { name: "Holstein Kiel", code: "c-holstein-kiel", league: "Bundesliga" },
  { name: "St. Pauli", code: "c-st-pauli", league: "Bundesliga" },
  { name: "Bochum", code: "c-bochum", league: "Bundesliga" },
  { name: "Paris Saint-Germain", code: "c-paris-saint-germain", league: "Ligue 1" },
  { name: "Marseille", code: "c-marseille", league: "Ligue 1" },
  { name: "Monaco", code: "c-monaco", league: "Ligue 1" },
  { name: "Lille", code: "c-lille", league: "Ligue 1" },
  { name: "Lyon", code: "c-lyon", league: "Ligue 1" },
  { name: "Nice", code: "c-nice", league: "Ligue 1" },
  { name: "Lens", code: "c-lens", league: "Ligue 1" },
  { name: "Rennes", code: "c-rennes", league: "Ligue 1" },
  { name: "Reims", code: "c-reims", league: "Ligue 1" },
  { name: "Toulouse", code: "c-toulouse", league: "Ligue 1" },
  { name: "Nantes", code: "c-nantes", league: "Ligue 1" },
  { name: "Strasbourg", code: "c-strasbourg", league: "Ligue 1" },
  { name: "Montpellier", code: "c-montpellier", league: "Ligue 1" },
  { name: "Brest", code: "c-brest", league: "Ligue 1" },
  { name: "Le Havre", code: "c-le-havre", league: "Ligue 1" },
  { name: "Angers", code: "c-angers", league: "Ligue 1" },
  { name: "Auxerre", code: "c-auxerre", league: "Ligue 1" },
  { name: "Saint-Etienne", code: "c-saint-etienne", league: "Ligue 1" },
  { name: "FC Santa Coloma", code: "c-fc-santa-coloma", league: "Andorran Primera Divisio" },
  { name: "Inter Club d'Escaldes", code: "c-inter-club-d-escaldes", league: "Andorran Primera Divisio" },
  { name: "UE Santa Coloma", code: "c-ue-santa-coloma", league: "Andorran Primera Divisio" },
  { name: "Atletic Club d'Escaldes", code: "c-atletic-club-d-escaldes", league: "Andorran Primera Divisio" },
  { name: "Penya Encarnada d'Andorra", code: "c-penya-encarnada-d-andorra", league: "Andorran Primera Divisio" },
  { name: "UE Engordany", code: "c-ue-engordany", league: "Andorran Primera Divisio" },
  { name: "CE Principat", code: "c-ce-principat", league: "Andorran Primera Divisio" },
  { name: "FC Lusitans", code: "c-fc-lusitans", league: "Andorran Primera Divisio" },
  { name: "FCSB", code: "c-fcsb", league: "Romanian Liga I" },
  { name: "CFR Cluj", code: "c-cfr-cluj", league: "Romanian Liga I" },
  { name: "Universitatea Craiova", code: "c-universitatea-craiova", league: "Romanian Liga I" },
  { name: "Rapid Bucuresti", code: "c-rapid-bucuresti", league: "Romanian Liga I" },
  { name: "Farul Constanta", code: "c-farul-constanta", league: "Romanian Liga I" },
  { name: "Sepsi OSK", code: "c-sepsi-osk", league: "Romanian Liga I" },
  { name: "UTA Arad", code: "c-uta-arad", league: "Romanian Liga I" },
  { name: "Petrolul Ploiesti", code: "c-petrolul-ploiesti", league: "Romanian Liga I" },
  { name: "Dinamo Bucuresti", code: "c-dinamo-bucuresti", league: "Romanian Liga I" },
  { name: "Botosani", code: "c-botosani", league: "Romanian Liga I" },
  { name: "Hermannstadt", code: "c-hermannstadt", league: "Romanian Liga I" },
  { name: "Unirea Slobozia", code: "c-unirea-slobozia", league: "Romanian Liga I" },
  { name: "Gloria Buzau", code: "c-gloria-buzau", league: "Romanian Liga I" },
  { name: "Politehnica Iasi", code: "c-politehnica-iasi", league: "Romanian Liga I" },
  { name: "Universitatea Cluj", code: "c-universitatea-cluj", league: "Romanian Liga I" },
  { name: "Otelul Galati", code: "c-otelul-galati", league: "Romanian Liga I" },
];
const ALL_TEAMS = [...COUNTRIES, ...CLUBS];
const CLUB_CREST_ICON = 'https://twemoji.maxcdn.com/v/latest/72x72/1f6e1.png';
function getTeamThumbnail(team) {
  if (!team?.code) return null;
  return team.code.startsWith('c-') ? CLUB_CREST_ICON : cdnFlag(team.code);
}

// ============================================================
// FIFA WORLD RANKING (official Coca-Cola Men's World Ranking, October
// 2026 — the full published table, not just a top-30 slice). National
// teams on this list get their match "strength" from their actual rank;
// everyone else (unranked micro-nations and all clubs) falls back to
// their squad's average player rating.
// ============================================================
const FIFA_RANKING = {
  es: 1, ar: 2, fr: 3, 'gb-eng': 4, pt: 5, br: 6, ma: 7, be: 8, nl: 9, mx: 10,
  co: 11, ch: 12, de: 13, hr: 14, it: 15, us: 16, jp: 17, sn: 18, no: 19, uy: 20,
  dk: 21, at: 22, ir: 23, ec: 24, eg: 25, au: 26, ca: 27, dz: 28, ci: 29, ng: 30,
  tr: 31, kr: 32, py: 33, se: 34,
  ua: 36, pl: 37, hu: 38, 'gb-wls': 39, cd: 40,
  gr: 41, cm: 42, 'gb-sct': 43, rs: 44, sk: 45, pa: 46, ml: 47, za: 48, ve: 49, cz: 50,
  pe: 51, si: 52, cl: 53, cr: 54, sa: 55, ie: 56, ba: 57, ro: 58, uz: 59, qa: 60,
  tn: 61, bf: 62, iq: 63, ae: 65, al: 66, hn: 67, cv: 68, jm: 69, gh: 70,
  mk: 71, jo: 72, is: 73, ge: 74, fi: 75, il: 77, bo: 78, me: 79,
  om: 81, gn: 82, ht: 83, ga: 84, sy: 85, ug: 86, nz: 87, ao: 88, bj: 89, bg: 90,
  zm: 91, ps: 92, th: 93, by: 94, gt: 95, cn: 96, bh: 97, mz: 98, vn: 99, tj: 100,
  lu: 101, sv: 102, gq: 103, kg: 104, tt: 105, mg: 106, km: 107, gm: 109, mr: 110,
  ne: 111, lb: 112, ly: 113, ke: 114, tz: 115, id: 116, kz: 117, sd: 118, rw: 119, tg: 120,
  kp: 121, ee: 122, na: 123, gw: 124, cy: 125, sr: 128, mw: 129, zw: 130,
  sl: 131, cg: 132, my: 133, kw: 134, do: 135, ph: 136, ni: 137, in: 138, tm: 139, bi: 140,
  bw: 141, gy: 142, lv: 143, ye: 144, cf: 145, lr: 146, et: 147, lt: 148, sg: 149, ls: 150,
  kn: 151, sb: 152, fj: 154, md: 158, mm: 159, mt: 160, vu: 161, cu: 162, ag: 163, sz: 164,
  lc: 165, vc: 166, pg: 167, af: 168, gd: 169, ss: 170, mv: 173, bb: 174, ad: 175,
  kh: 177, np: 178, mu: 179, bz: 180, td: 181, bd: 183, er: 184, lk: 185, dm: 186,
  la: 188, ws: 189, mn: 190, bt: 192, st: 194, dj: 195, bn: 196, pk: 197, to: 199, so: 200,
  tl: 202,
};
// Top-30 nations are the elite — strength drops fast rank-to-rank there,
// since a real gap separates #1 from #30. The very top of the table gets
// an extra step up on top of that: #1, #2 and #3 are pulled further apart
// from each other and from the rest of the top 30, so the #1 side doesn't
// just feel marginally better than #4 — it feels like a different class
// of team. Past rank 30 the drop-off flattens out (a #60 side and a #90
// side are both "good but not elite") down to a floor around 45 for the
// lowest-ranked nations in the table.
function rankToStrength(rank) {
  if (rank === 1) return 100;
  if (rank === 2) return 90;
  if (rank === 3) return 86;
  if (rank <= 30) return 80 - (rank - 4) * (9 / 26); // #4 -> 80, #30 -> 71
  return Math.max(45, 71 - (rank - 30) * ((71 - 45) / (203 - 30)));
}
// ------------------------------------------------------------
// LIVE WORLD RANKING — a mutable, saved copy of FIFA_RANKING that the
// game actually plays off of. FIFA_RANKING above stays fixed as the
// real-world baseline; data.liveRanking starts as a copy of it but can
// shift during play (see protectTopRankTeam below), and persists across
// restarts the same way the rest of `data` does. Lazily initialized here
// (rather than in loadData()) so it's never read before FIFA_RANKING
// itself has finished being declared.
// ------------------------------------------------------------
function ensureLiveRanking() {
  if (!data.liveRanking) data.liveRanking = { ...FIFA_RANKING };
  if (!data.rankProtectionSaves) data.rankProtectionSaves = {};
}
function getRankOneCode() {
  ensureLiveRanking();
  for (const code of Object.keys(data.liveRanking)) {
    if (data.liveRanking[code] === 1) return code;
  }
  return null;
}
// How many times the #1 side has to be "saved" from a loss (see
// protectTopRankTeam) before they get knocked off the top spot.
const TOP_RANK_LOSS_TOLERANCE = 10;
// The #1 ranked nation doesn't actually lose matches — on a bad day they
// draw instead, applied as a correction to the final score (and, if it
// still comes down to penalties, to who wins the shootout). But that
// protection isn't free: every time it has to kick in counts as a near-miss
// loss, and after enough of those (10) the #1 side is knocked down to #2
// or #3 and whoever they swap with takes over the top spot — and the
// protection — from then on. Every other matchup stays fully
// random/upset-capable; only the very top of the table works this way.
function recordTopRankSave(code) {
  ensureLiveRanking();
  data.rankProtectionSaves[code] = (data.rankProtectionSaves[code] || 0) + 1;
  if (data.rankProtectionSaves[code] < TOP_RANK_LOSS_TOLERANCE) return null;
  const targetRank = Math.random() < 0.5 ? 2 : 3;
  const targetCode = Object.keys(data.liveRanking).find((c) => data.liveRanking[c] === targetRank);
  if (!targetCode) return null;
  data.liveRanking[code] = targetRank;
  data.liveRanking[targetCode] = 1;
  data.rankProtectionSaves[code] = 0;
  return { droppedCode: code, droppedToRank: targetRank, newTopCode: targetCode };
}
function protectTopRankTeam(teamA, teamB, goalsA, goalsB) {
  const rankOne = getRankOneCode();
  if (teamA?.code === rankOne && goalsA < goalsB) return [goalsB, goalsB, recordTopRankSave(rankOne)];
  if (teamB?.code === rankOne && goalsB < goalsA) return [goalsA, goalsA, recordTopRankSave(rankOne)];
  return [goalsA, goalsB, null];
}
function protectTopRankPenaltyWinner(teamA, teamB, teamAId, teamBId, defaultWinnerId) {
  const rankOne = getRankOneCode();
  if (teamA?.code === rankOne) return teamAId;
  if (teamB?.code === rankOne) return teamBId;
  return defaultWinnerId;
}
function countryNameForCode(code) { return ALL_TEAMS.find((t) => t.code === code)?.name || code; }
function rankChangeAnnouncement(demotion) {
  if (!demotion) return null;
  return `📉 **${countryNameForCode(demotion.droppedCode)}** has been ground down by too many near-losses and drops to **#${demotion.droppedToRank}** in the world ranking — **${countryNameForCode(demotion.newTopCode)}** rises to **#1**!`;
}
// ------------------------------------------------------------
// GROUP DISPLAY — flag emoji + a 3-column grid of groups, like a real
// tournament draw graphic. Inline embed fields render three across.
// ------------------------------------------------------------
const GROUP_LETTERS = 'ABCDEFGHIJKLMNOP';
function flagEmoji(code) {
  if (!code) return '🏳️';
  if (code.startsWith('c-')) return '🛡️';
  if (/^[a-z]{2}$/.test(code)) {
    return String.fromCodePoint(...code.toUpperCase().split('').map((ch) => 0x1F1E6 + ch.charCodeAt(0) - 65));
  }
  if (/^gb-[a-z]{3}$/.test(code)) { // England / Scotland / Wales subdivision flags
    const tag = ('gb' + code.slice(3)).split('').map((ch) => 0xE0000 + ch.charCodeAt(0));
    return String.fromCodePoint(0x1F3F4, ...tag, 0xE007F);
  }
  return '🏳️';
}
function plainTeamName(team) { return (team?.name || 'Unknown').replace(/ \(AI — [A-Za-z]+\)$/, ''); }
function groupsEmbed(t, title, withStandings) {
  const embed = new EmbedBuilder().setTitle(title).setColor(0x3498db);
  t.groups.forEach((g, i) => {
    let lines;
    if (withStandings) {
      lines = groupStandings(g, t.groupMatches[i]).map((row, pos) => {
        const team = getTeam(row.id);
        return `${pos + 1}. ${flagEmoji(team?.code)} ${plainTeamName(team)} — ${row.pts} pts (${row.gf - row.ga >= 0 ? '+' : ''}${row.gf - row.ga})`;
      });
    } else {
      lines = g.map((id) => { const team = getTeam(id); return `${flagEmoji(team?.code)} ${plainTeamName(team)}`; });
    }
    embed.addFields({ name: `GROUP ${GROUP_LETTERS[i]}`, value: lines.join('\n'), inline: true });
  });
  return embed;
}
// Pot-style draw: rank every team by strength, cut into pots of `numGroups`,
// and deal one team from each pot into each group — so the top seeds are
// spread across groups instead of random chance stacking them together.
function drawGroups(participants, numGroups) {
  const sorted = [...participants].sort((a, b) => teamStrength(getTeam(b), getSquadPlayers(b)) - teamStrength(getTeam(a), getSquadPlayers(a)));
  const groups = Array.from({ length: numGroups }, () => []);
  for (let start = 0; start < sorted.length; start += numGroups) {
    const pot = shuffle(sorted.slice(start, start + numGroups));
    const slots = shuffle(groups.map((_, idx) => idx)).slice(0, pot.length);
    pot.forEach((id, k) => groups[slots[k]].push(id));
  }
  return groups;
}
function opponentLiveRank(code) {
  ensureLiveRanking();
  return code ? data.liveRanking[code] || null : null;
}
// ------------------------------------------------------------
// SPAIN — a fixed identity rule (not tied to who currently holds #1, the
// way the generic protectTopRankTeam above is), graded by how good the
// OPPONENT is right now:
//   • opponent ranked #2-#4: a genuine toss-up — no correction, Spain can
//     actually lose these.
//   • everyone else (ranked #5 or lower, including unranked minnows):
//     Spain draws at worst — a loss gets corrected to a draw, same as
//     the generic top-rank protection, and they win it on penalties too.
// This replaces the generic #1 protection for any match Spain plays in
// (so the 2-4 "hard fight" tier can't be overridden by it), but leaves
// the generic system fully in place for every other matchup.
// ------------------------------------------------------------
const SPAIN_CODE = 'es';
function isSpainHardFightTier(oppRank) { return oppRank != null && oppRank >= 2 && oppRank <= 4; }
function applySpainTierGoals(teamA, teamB, goalsA, goalsB) {
  const aIsSpain = teamA?.code === SPAIN_CODE;
  const bIsSpain = teamB?.code === SPAIN_CODE;
  const oppRank = opponentLiveRank(aIsSpain ? teamB?.code : teamA?.code);
  if (isSpainHardFightTier(oppRank)) return [goalsA, goalsB]; // hard fight — untouched
  if (aIsSpain && goalsA < goalsB) return [goalsB, goalsB];
  if (bIsSpain && goalsB < goalsA) return [goalsA, goalsA];
  return [goalsA, goalsB];
}
function applySpainTierPenaltyWinner(teamA, teamB, teamAId, teamBId, defaultWinnerId) {
  const aIsSpain = teamA?.code === SPAIN_CODE;
  const bIsSpain = teamB?.code === SPAIN_CODE;
  const oppRank = opponentLiveRank(aIsSpain ? teamB?.code : teamA?.code);
  if (isSpainHardFightTier(oppRank)) return defaultWinnerId; // fair shootout
  if (aIsSpain) return teamAId;
  if (bIsSpain) return teamBId;
  return defaultWinnerId;
}
// The single entry point match code should call: routes to the Spain
// identity rule whenever Spain's playing, otherwise falls back to the
// generic "whoever currently holds #1" protection.
function applyEndgameGoals(teamA, teamB, goalsA, goalsB) {
  if (teamA?.code === SPAIN_CODE || teamB?.code === SPAIN_CODE) {
    return [...applySpainTierGoals(teamA, teamB, goalsA, goalsB), null];
  }
  const [gA, gB, demotion] = protectTopRankTeam(teamA, teamB, goalsA, goalsB);
  const [mA, mB] = applyUpperTierGoals(teamA, teamB, gA, gB);
  return [mA, mB, demotion];
}
function applyEndgamePenaltyWinner(teamA, teamB, teamAId, teamBId, defaultWinnerId) {
  if (teamA?.code === SPAIN_CODE || teamB?.code === SPAIN_CODE) {
    return applySpainTierPenaltyWinner(teamA, teamB, teamAId, teamBId, defaultWinnerId);
  }
  const upper = upperTierPenaltyWinner(teamA, teamB, teamAId, teamBId);
  if (upper) return upper;
  return protectTopRankPenaltyWinner(teamA, teamB, teamAId, teamBId, defaultWinnerId);
}
// ------------------------------------------------------------
// RANKS #2-#4 — never lose to anyone outside the top 15 (ranked 16th or
// lower, or unranked): a loss gets corrected to a draw and they win the
// shootout. Against the top 15 they get no help at all. Keyed to whoever
// currently sits at #2-#4 in the live ranking.
// ------------------------------------------------------------
function isUpperTierProtected(team, opp) {
  const rank = opponentLiveRank(team?.code);
  if (rank == null || rank < 2 || rank > 4) return false;
  const oppRank = opponentLiveRank(opp?.code);
  return oppRank == null || oppRank > 15;
}
function applyUpperTierGoals(teamA, teamB, goalsA, goalsB) {
  if (isUpperTierProtected(teamA, teamB) && goalsA < goalsB) return [goalsB, goalsB];
  if (isUpperTierProtected(teamB, teamA) && goalsB < goalsA) return [goalsA, goalsA];
  return [goalsA, goalsB];
}
function upperTierPenaltyWinner(teamA, teamB, teamAId, teamBId) {
  if (isUpperTierProtected(teamA, teamB)) return teamAId;
  if (isUpperTierProtected(teamB, teamA)) return teamBId;
  return null;
}
function squadAverageRating(squadPlayers) {
  if (!squadPlayers || squadPlayers.length === 0) return 65;
  const sum = squadPlayers.reduce((acc, p) => acc + (p.rating || 65), 0);
  return sum / squadPlayers.length;
}
// The single "how good is this team right now" number used to bias match
// results. Ranked national teams use their real-world rank; everyone else
// (clubs, unranked countries, custom city teams) uses their squad quality.
function teamStrength(team, squadPlayers) {
  ensureLiveRanking();
  if (team?.code && data.liveRanking[team.code]) return rankToStrength(data.liveRanking[team.code]);
  return squadAverageRating(squadPlayers);
}

// ---------- Team / player helpers ----------
function getTeam(userId) { return data.teams[userId] || null; }
function getCityTeam(userId) { return data.cityTeams[userId] || null; }
// A country (or club) is only "taken" within the server where it's being
// claimed — the same code can be picked by different people in different
// servers. Your own team itself is still the same team everywhere (coins,
// squad, trophies, etc. all stay global), so this just checks whether
// anyone else CURRENTLY IN THIS GUILD already has that code.
async function isCountryTaken(code, guild, excludeUserId) {
  // Every server has its own separate data, so "taken" only ever means
  // taken by someone (human or AI) in THIS server.
  return Object.entries(data.teams).some(([uid, t]) => t.code === code && uid !== excludeUserId);
}
function getCoins(userId) { return data.coins[userId] || 0; }
function addCoins(userId, amount) { data.coins[userId] = Math.max(0, (data.coins[userId] || 0) + amount); }
// A match that went to penalties was a DRAW over 90 (or 120) minutes —
// the shootout only decides who advances/gets the coin reward, so it
// records as a draw in each team's W-L-D record for both sides, not a
// win for the penalty winner and a loss for the penalty loser. A match
// settled outright in normal/extra time still records as a normal win/loss.
function recordMatchResult(teamA, teamB, teamAId, teamBId, winnerId, penalties) {
  if (penalties) {
    if (teamA?.wins !== undefined) teamA.draws = (teamA.draws || 0) + 1;
    if (teamB?.wins !== undefined) teamB.draws = (teamB.draws || 0) + 1;
    return;
  }
  if (teamA?.wins !== undefined) (winnerId === teamAId ? teamA.wins++ : teamA.losses++);
  if (teamB?.wins !== undefined) (winnerId === teamBId ? teamB.wins++ : teamB.losses++);
}
function getBoosts(userId) { data.boosts[userId] = data.boosts[userId] || {}; return data.boosts[userId]; }
function getSquadPlayers(userId) {
  const team = getTeam(userId);
  if (!team?.squad) return [];
  return team.squad.map((id) => data.players[id]).filter(Boolean);
}
function makePlayerId(name) {
  return `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Math.floor(Math.random() * 10000)}`;
}

// ============================================================
// DEFAULT SQUADS — real rosters seeded automatically so picking that
// country doesn't leave you with an empty squad. Reflects each nation's
// core 2026 FIFA World Cup starting XI (or best-known regular lineup).
// ============================================================
const DEFAULT_SQUADS = {
  br: [
    { name: 'Alisson', position: 'GK', rating: 89 },
    { name: 'Danilo', position: 'DEF', rating: 82 },
    { name: 'Marquinhos', position: 'DEF', rating: 87 },
    { name: 'Gabriel Magalhães', position: 'DEF', rating: 85 },
    { name: 'Douglas Santos', position: 'DEF', rating: 80 },
    { name: 'Bruno Guimarães', position: 'MID', rating: 87 },
    { name: 'Casemiro', position: 'MID', rating: 85 },
    { name: 'Raphinha', position: 'MID', rating: 88 },
    { name: 'Neymar Jr', position: 'FWD', rating: 88 },
    { name: 'Vinícius Júnior', position: 'FWD', rating: 91 },
    { name: 'Gabriel Martinelli', position: 'FWD', rating: 85 },
  ],
  'gb-eng': [
    { name: 'Jordan Pickford', position: 'GK', rating: 84 },
    { name: 'Reece James', position: 'DEF', rating: 84 },
    { name: 'John Stones', position: 'DEF', rating: 84 },
    { name: 'Marc Guehi', position: 'DEF', rating: 83 },
    { name: 'Nico O\'Reilly', position: 'DEF', rating: 78 },
    { name: 'Declan Rice', position: 'MID', rating: 88 },
    { name: 'Jude Bellingham', position: 'MID', rating: 90 },
    { name: 'Elliot Anderson', position: 'MID', rating: 79 },
    { name: 'Bukayo Saka', position: 'FWD', rating: 88 },
    { name: 'Harry Kane', position: 'FWD', rating: 89 },
    { name: 'Marcus Rashford', position: 'FWD', rating: 84 },
  ],
  ma: [
    { name: 'Yassine Bounou', position: 'GK', rating: 85 },
    { name: 'Achraf Hakimi', position: 'DEF', rating: 88 },
    { name: 'Issa Diop', position: 'DEF', rating: 80 },
    { name: 'Chadi Riad', position: 'DEF', rating: 79 },
    { name: 'Noussair Mazraoui', position: 'DEF', rating: 82 },
    { name: 'Ayyoub Bouaddi', position: 'MID', rating: 78 },
    { name: 'Neil El Aynaoui', position: 'MID', rating: 79 },
    { name: 'Azzedine Ounahi', position: 'MID', rating: 81 },
    { name: 'Brahim Díaz', position: 'FWD', rating: 84 },
    { name: 'Bilal El Khannouss', position: 'FWD', rating: 81 },
    { name: 'Soufiane Rahimi', position: 'FWD', rating: 80 },
  ],
  no: [
    { name: 'Ørjan Nyland', position: 'GK', rating: 78 },
    { name: 'Julian Ryerson', position: 'DEF', rating: 82 },
    { name: 'Kristoffer Ajer', position: 'DEF', rating: 80 },
    { name: 'Leo Østigård', position: 'DEF', rating: 79 },
    { name: 'Fredrik Bjørkan', position: 'DEF', rating: 77 },
    { name: 'Martin Ødegaard', position: 'MID', rating: 88 },
    { name: 'Sander Berge', position: 'MID', rating: 80 },
    { name: 'Kristian Thorstvedt', position: 'MID', rating: 78 },
    { name: 'Antonio Nusa', position: 'FWD', rating: 83 },
    { name: 'Erling Haaland', position: 'FWD', rating: 94 },
    { name: 'Alexander Sørloth', position: 'FWD', rating: 84 },
  ],
  fr: [
    { name: 'Mike Maignan', position: 'GK', rating: 87 },
    { name: 'Jules Koundé', position: 'DEF', rating: 85 },
    { name: 'William Saliba', position: 'DEF', rating: 87 },
    { name: 'Dayot Upamecano', position: 'DEF', rating: 85 },
    { name: 'Théo Hernández', position: 'DEF', rating: 84 },
    { name: 'Adrien Rabiot', position: 'MID', rating: 82 },
    { name: 'Aurélien Tchouaméni', position: 'MID', rating: 85 },
    { name: 'Michael Olise', position: 'FWD', rating: 85 },
    { name: 'Désiré Doué', position: 'FWD', rating: 84 },
    { name: 'Kylian Mbappé', position: 'FWD', rating: 93 },
    { name: 'Ousmane Dembélé', position: 'FWD', rating: 89 },
  ],
  ar: [
    { name: 'Emiliano Martínez', position: 'GK', rating: 88 },
    { name: 'Nahuel Molina', position: 'DEF', rating: 82 },
    { name: 'Cristian Romero', position: 'DEF', rating: 86 },
    { name: 'Nicolás Otamendi', position: 'DEF', rating: 83 },
    { name: 'Facundo Medina', position: 'DEF', rating: 81 },
    { name: 'Rodrigo De Paul', position: 'MID', rating: 85 },
    { name: 'Enzo Fernández', position: 'MID', rating: 86 },
    { name: 'Alexis Mac Allister', position: 'MID', rating: 86 },
    { name: 'Lionel Messi', position: 'FWD', rating: 90 },
    { name: 'Julián Álvarez', position: 'FWD', rating: 87 },
    { name: 'Lautaro Martínez', position: 'FWD', rating: 87 },
  ],
  es: [
    { name: 'Unai Simón', position: 'GK', rating: 84 },
    { name: 'Dani Carvajal', position: 'DEF', rating: 84 },
    { name: 'Robin Le Normand', position: 'DEF', rating: 83 },
    { name: 'Aymeric Laporte', position: 'DEF', rating: 83 },
    { name: 'Marc Cucurella', position: 'DEF', rating: 82 },
    { name: 'Rodri', position: 'MID', rating: 90 },
    { name: 'Pedri', position: 'MID', rating: 88 },
    { name: 'Fabián Ruiz', position: 'MID', rating: 84 },
    { name: 'Lamine Yamal', position: 'FWD', rating: 89 },
    { name: 'Ferran Torres', position: 'FWD', rating: 82 },
    { name: 'Nico Williams', position: 'FWD', rating: 85 },
  ],
  pt: [
    { name: 'Diogo Costa', position: 'GK', rating: 85 },
    { name: 'João Cancelo', position: 'DEF', rating: 84 },
    { name: 'Rúben Dias', position: 'DEF', rating: 88 },
    { name: 'Gonçalo Inácio', position: 'DEF', rating: 81 },
    { name: 'Nuno Mendes', position: 'DEF', rating: 84 },
    { name: 'Vitinha', position: 'MID', rating: 86 },
    { name: 'Bruno Fernandes', position: 'MID', rating: 87 },
    { name: 'Bernardo Silva', position: 'MID', rating: 87 },
    { name: 'Cristiano Ronaldo', position: 'FWD', rating: 85 },
    { name: 'Rafael Leão', position: 'FWD', rating: 85 },
    { name: 'Gonçalo Ramos', position: 'FWD', rating: 82 },
  ],
  de: [
    { name: 'Marc-André ter Stegen', position: 'GK', rating: 87 },
    { name: 'Joshua Kimmich', position: 'DEF', rating: 87 },
    { name: 'Antonio Rüdiger', position: 'DEF', rating: 85 },
    { name: 'Jonathan Tah', position: 'DEF', rating: 82 },
    { name: 'David Raum', position: 'DEF', rating: 80 },
    { name: 'Robert Andrich', position: 'MID', rating: 79 },
    { name: 'Florian Wirtz', position: 'MID', rating: 88 },
    { name: 'Jamal Musiala', position: 'MID', rating: 89 },
    { name: 'Serge Gnabry', position: 'FWD', rating: 82 },
    { name: 'Kai Havertz', position: 'FWD', rating: 84 },
    { name: 'Leroy Sané', position: 'FWD', rating: 83 },
  ],
  nl: [
    { name: 'Bart Verbruggen', position: 'GK', rating: 81 },
    { name: 'Denzel Dumfries', position: 'DEF', rating: 83 },
    { name: 'Virgil van Dijk', position: 'DEF', rating: 87 },
    { name: 'Stefan de Vrij', position: 'DEF', rating: 80 },
    { name: 'Nathan Aké', position: 'DEF', rating: 81 },
    { name: 'Tijjani Reijnders', position: 'MID', rating: 84 },
    { name: 'Frenkie de Jong', position: 'MID', rating: 86 },
    { name: 'Xavi Simons', position: 'MID', rating: 85 },
    { name: 'Cody Gakpo', position: 'FWD', rating: 84 },
    { name: 'Memphis Depay', position: 'FWD', rating: 82 },
    { name: 'Donyell Malen', position: 'FWD', rating: 80 },
  ],
  us: [
    { name: 'Matt Turner', position: 'GK', rating: 78 },
    { name: 'Sergiño Dest', position: 'DEF', rating: 81 },
    { name: 'Tim Ream', position: 'DEF', rating: 76 },
    { name: 'Chris Richards', position: 'DEF', rating: 78 },
    { name: 'Antonee Robinson', position: 'DEF', rating: 80 },
    { name: 'Tyler Adams', position: 'MID', rating: 81 },
    { name: 'Weston McKennie', position: 'MID', rating: 82 },
    { name: 'Yunus Musah', position: 'MID', rating: 80 },
    { name: 'Christian Pulisic', position: 'FWD', rating: 85 },
    { name: 'Folarin Balogun', position: 'FWD', rating: 79 },
    { name: 'Timothy Weah', position: 'FWD', rating: 78 },
  ],
  be: [
    { name: 'Koen Casteels', position: 'GK', rating: 80 },
    { name: 'Jan Vertonghen', position: 'DEF', rating: 78 },
    { name: 'Wout Faes', position: 'DEF', rating: 79 },
    { name: 'Zeno Debast', position: 'DEF', rating: 79 },
    { name: 'Arthur Theate', position: 'DEF', rating: 78 },
    { name: 'Amadou Onana', position: 'MID', rating: 82 },
    { name: 'Youri Tielemans', position: 'MID', rating: 81 },
    { name: 'Kevin De Bruyne', position: 'MID', rating: 88 },
    { name: 'Jérémy Doku', position: 'FWD', rating: 84 },
    { name: 'Romelu Lukaku', position: 'FWD', rating: 83 },
    { name: 'Loïs Openda', position: 'FWD', rating: 83 },
  ],
  uy: [
    { name: 'Sergio Rochet', position: 'GK', rating: 81 },
    { name: 'Ronald Araújo', position: 'DEF', rating: 85 },
    { name: 'José María Giménez', position: 'DEF', rating: 83 },
    { name: 'Sebastián Cáceres', position: 'DEF', rating: 78 },
    { name: 'Guillermo Varela', position: 'DEF', rating: 76 },
    { name: 'Manuel Ugarte', position: 'MID', rating: 82 },
    { name: 'Federico Valverde', position: 'MID', rating: 88 },
    { name: 'Rodrigo Bentancur', position: 'MID', rating: 82 },
    { name: 'Facundo Pellistri', position: 'FWD', rating: 79 },
    { name: 'Darwin Núñez', position: 'FWD', rating: 84 },
    { name: 'Cristhian Olivera', position: 'FWD', rating: 76 },
  ],
  hr: [
    { name: 'Dominik Livaković', position: 'GK', rating: 83 },
    { name: 'Josip Stanišić', position: 'DEF', rating: 79 },
    { name: 'Joško Gvardiol', position: 'DEF', rating: 86 },
    { name: 'Josip Šutalo', position: 'DEF', rating: 79 },
    { name: 'Borna Sosa', position: 'DEF', rating: 77 },
    { name: 'Luka Modrić', position: 'MID', rating: 86 },
    { name: 'Martin Baturina', position: 'MID', rating: 80 },
    { name: 'Mateo Kovačić', position: 'MID', rating: 83 },
    { name: 'Ante Budimir', position: 'FWD', rating: 78 },
    { name: 'Andrej Kramarić', position: 'FWD', rating: 80 },
    { name: 'Marko Pjaca', position: 'FWD', rating: 75 },
  ],
  mx: [
    { name: 'Luis Malagón', position: 'GK', rating: 78 },
    { name: 'Jorge Sánchez', position: 'DEF', rating: 77 },
    { name: 'Johan Vásquez', position: 'DEF', rating: 78 },
    { name: 'César Montes', position: 'DEF', rating: 77 },
    { name: 'Gerardo Arteaga', position: 'DEF', rating: 78 },
    { name: 'Edson Álvarez', position: 'MID', rating: 82 },
    { name: 'Orbelín Pineda', position: 'MID', rating: 77 },
    { name: 'Luis Chávez', position: 'MID', rating: 79 },
    { name: 'Santiago Giménez', position: 'FWD', rating: 82 },
    { name: 'Hirving Lozano', position: 'FWD', rating: 80 },
    { name: 'Gilberto Mora', position: 'FWD', rating: 78 },
  ],
  kr: [
    { name: 'Jo Hyeon-woo', position: 'GK', rating: 78 },
    { name: 'Kim Min-jae', position: 'DEF', rating: 85 },
    { name: 'Kim Young-gwon', position: 'DEF', rating: 78 },
    { name: 'Kim Jin-su', position: 'DEF', rating: 77 },
    { name: 'Park Yong-woo', position: 'MID', rating: 79 },
    { name: 'Hong Hyun-seok', position: 'MID', rating: 78 },
    { name: 'Lee Kang-in', position: 'MID', rating: 84 },
    { name: 'Son Heung-min', position: 'FWD', rating: 87 },
    { name: 'Hwang Hee-chan', position: 'FWD', rating: 82 },
    { name: 'Cho Gue-sung', position: 'FWD', rating: 78 },
  ],
  cz: [
    { name: 'Jindřich Staněk', position: 'GK', rating: 77 },
    { name: 'Vladimír Coufal', position: 'DEF', rating: 79 },
    { name: 'Ladislav Krejčí', position: 'DEF', rating: 78 },
    { name: 'Robin Hranáč', position: 'DEF', rating: 77 },
    { name: 'David Doudera', position: 'DEF', rating: 76 },
    { name: 'Tomáš Souček', position: 'MID', rating: 82 },
    { name: 'Antonín Barák', position: 'MID', rating: 78 },
    { name: 'Lukáš Provod', position: 'MID', rating: 77 },
    { name: 'Patrik Schick', position: 'FWD', rating: 84 },
    { name: 'Adam Hložek', position: 'FWD', rating: 79 },
    { name: 'Václav Černý', position: 'FWD', rating: 77 },
  ],
  ca: [
    { name: 'Milan Borjan', position: 'GK', rating: 78 },
    { name: 'Kamal Miller', position: 'DEF', rating: 78 },
    { name: 'Moise Bombito', position: 'DEF', rating: 78 },
    { name: 'Richie Laryea', position: 'DEF', rating: 78 },
    { name: 'Alphonso Davies', position: 'DEF', rating: 85 },
    { name: 'Stephen Eustáquio', position: 'MID', rating: 80 },
    { name: 'Ismaël Koné', position: 'MID', rating: 79 },
    { name: 'Tajon Buchanan', position: 'MID', rating: 80 },
    { name: 'Jonathan David', position: 'FWD', rating: 85 },
    { name: 'Cyle Larin', position: 'FWD', rating: 78 },
    { name: 'Jacob Shaffelburg', position: 'FWD', rating: 76 },
  ],
  ch: [
    { name: 'Gregor Kobel', position: 'GK', rating: 84 },
    { name: 'Manuel Akanji', position: 'DEF', rating: 84 },
    { name: 'Ricardo Rodríguez', position: 'DEF', rating: 77 },
    { name: 'Nico Elvedi', position: 'DEF', rating: 79 },
    { name: 'Eray Cömert', position: 'DEF', rating: 77 },
    { name: 'Granit Xhaka', position: 'MID', rating: 85 },
    { name: 'Remo Freuler', position: 'MID', rating: 80 },
    { name: 'Ardon Jashari', position: 'MID', rating: 79 },
    { name: 'Dan Ndoye', position: 'FWD', rating: 82 },
    { name: 'Breel Embolo', position: 'FWD', rating: 81 },
    { name: 'Zeki Amdouni', position: 'FWD', rating: 79 },
  ],
  'gb-sct': [
    { name: 'Craig Gordon', position: 'GK', rating: 76 },
    { name: 'Andy Robertson', position: 'DEF', rating: 82 },
    { name: 'Kieran Tierney', position: 'DEF', rating: 79 },
    { name: 'Grant Hanley', position: 'DEF', rating: 76 },
    { name: 'John Souttar', position: 'DEF', rating: 76 },
    { name: 'Scott McTominay', position: 'MID', rating: 84 },
    { name: 'John McGinn', position: 'MID', rating: 81 },
    { name: 'Ryan Christie', position: 'MID', rating: 78 },
    { name: 'Che Adams', position: 'FWD', rating: 78 },
    { name: 'Lyndon Dykes', position: 'FWD', rating: 76 },
    { name: 'Ben Doak', position: 'FWD', rating: 78 },
  ],
  py: [
    { name: 'Roberto Fernández', position: 'GK', rating: 78 },
    { name: 'Gustavo Gómez', position: 'DEF', rating: 82 },
    { name: 'Omar Alderete', position: 'DEF', rating: 80 },
    { name: 'Fabián Balbuena', position: 'DEF', rating: 78 },
    { name: 'Alberto Espínola', position: 'DEF', rating: 75 },
    { name: 'Mathías Villasanti', position: 'MID', rating: 78 },
    { name: 'Damián Bobadilla', position: 'MID', rating: 76 },
    { name: 'Miguel Almirón', position: 'MID', rating: 82 },
    { name: 'Julio Enciso', position: 'FWD', rating: 80 },
    { name: 'Antonio Sanabria', position: 'FWD', rating: 78 },
    { name: 'Ramón Sosa', position: 'FWD', rating: 77 },
  ],
  au: [
    { name: 'Joe Gauci', position: 'GK', rating: 77 },
    { name: 'Harry Souttar', position: 'DEF', rating: 79 },
    { name: 'Milos Degenek', position: 'DEF', rating: 77 },
    { name: 'Aziz Behich', position: 'DEF', rating: 76 },
    { name: 'Kai Trewin', position: 'DEF', rating: 74 },
    { name: 'Jackson Irvine', position: 'MID', rating: 79 },
    { name: 'Aiden O\'Neill', position: 'MID', rating: 76 },
    { name: 'Cameron Devlin', position: 'MID', rating: 75 },
    { name: 'Mathew Leckie', position: 'FWD', rating: 76 },
    { name: 'Awer Mabil', position: 'FWD', rating: 76 },
    { name: 'Nestory Irankunda', position: 'FWD', rating: 78 },
  ],
  tr: [
    { name: 'Uğurcan Çakır', position: 'GK', rating: 81 },
    { name: 'Zeki Çelik', position: 'DEF', rating: 79 },
    { name: 'Merih Demiral', position: 'DEF', rating: 82 },
    { name: 'Abdülkerim Bardakcı', position: 'DEF', rating: 77 },
    { name: 'Ferdi Kadıoğlu', position: 'DEF', rating: 80 },
    { name: 'Hakan Çalhanoğlu', position: 'MID', rating: 86 },
    { name: 'Orkun Kökçü', position: 'MID', rating: 81 },
    { name: 'İsmail Yüksek', position: 'MID', rating: 77 },
    { name: 'Arda Güler', position: 'FWD', rating: 85 },
    { name: 'Kenan Yıldız', position: 'FWD', rating: 84 },
    { name: 'Kerem Aktürkoğlu', position: 'FWD', rating: 79 },
  ],
  ec: [
    { name: 'Hernán Galíndez', position: 'GK', rating: 78 },
    { name: 'Piero Hincapié', position: 'DEF', rating: 83 },
    { name: 'Willian Pacho', position: 'DEF', rating: 82 },
    { name: 'Pervis Estupiñán', position: 'DEF', rating: 81 },
    { name: 'Ángelo Preciado', position: 'DEF', rating: 78 },
    { name: 'Moisés Caicedo', position: 'MID', rating: 87 },
    { name: 'José Cifuentes', position: 'MID', rating: 78 },
    { name: 'Kendry Páez', position: 'MID', rating: 80 },
    { name: 'Enner Valencia', position: 'FWD', rating: 79 },
    { name: 'Gonzalo Plata', position: 'FWD', rating: 78 },
    { name: 'Jeremy Sarmiento', position: 'FWD', rating: 77 },
  ],
  ci: [
    { name: 'Yahia Fofana', position: 'GK', rating: 78 },
    { name: 'Wilfried Singo', position: 'DEF', rating: 82 },
    { name: 'Evan Ndicka', position: 'DEF', rating: 82 },
    { name: 'Ousmane Diomande', position: 'DEF', rating: 81 },
    { name: 'Ghislain Konan', position: 'DEF', rating: 77 },
    { name: 'Franck Kessié', position: 'MID', rating: 83 },
    { name: 'Jean Séri', position: 'MID', rating: 79 },
    { name: 'Ibrahim Sangaré', position: 'MID', rating: 80 },
    { name: 'Simon Adingra', position: 'FWD', rating: 80 },
    { name: 'Yoan-Ange Bonny', position: 'FWD', rating: 77 },
    { name: 'Nicolas Pépé', position: 'FWD', rating: 78 },
  ],
  jp: [
    { name: 'Zion Suzuki', position: 'GK', rating: 79 },
    { name: 'Takehiro Tomiyasu', position: 'DEF', rating: 81 },
    { name: 'Ko Itakura', position: 'DEF', rating: 79 },
    { name: 'Hiroki Ito', position: 'DEF', rating: 78 },
    { name: 'Yukinari Sugawara', position: 'DEF', rating: 77 },
    { name: 'Hidemasa Morita', position: 'MID', rating: 80 },
    { name: 'Ao Tanaka', position: 'MID', rating: 79 },
    { name: 'Daichi Kamada', position: 'MID', rating: 80 },
    { name: 'Takefusa Kubo', position: 'FWD', rating: 85 },
    { name: 'Kaoru Mitoma', position: 'FWD', rating: 85 },
    { name: 'Ritsu Dōan', position: 'FWD', rating: 82 },
  ],
  se: [
    { name: 'Robin Olsen', position: 'GK', rating: 78 },
    { name: 'Pontus Jansson', position: 'DEF', rating: 78 },
    { name: 'Emil Krafth', position: 'DEF', rating: 76 },
    { name: 'Ludwig Augustinsson', position: 'DEF', rating: 76 },
    { name: 'Gustav Isaksson', position: 'DEF', rating: 74 },
    { name: 'Yasin Ayari', position: 'MID', rating: 79 },
    { name: 'Jesper Karlström', position: 'MID', rating: 75 },
    { name: 'Dejan Kulusevski', position: 'MID', rating: 85 },
    { name: 'Alexander Isak', position: 'FWD', rating: 88 },
    { name: 'Viktor Gyökeres', position: 'FWD', rating: 87 },
    { name: 'Anthony Elanga', position: 'FWD', rating: 81 },
  ],
  tn: [
    { name: 'Aymen Dahmen', position: 'GK', rating: 78 },
    { name: 'Mohamed Dräger', position: 'DEF', rating: 77 },
    { name: 'Yassine Meriah', position: 'DEF', rating: 76 },
    { name: 'Ali Abdi', position: 'DEF', rating: 76 },
    { name: 'Bilel Ifa', position: 'DEF', rating: 75 },
    { name: 'Ellyes Skhiri', position: 'MID', rating: 81 },
    { name: 'Aïssa Laïdouni', position: 'MID', rating: 79 },
    { name: 'Hannibal Mejbri', position: 'MID', rating: 80 },
    { name: 'Youssef Msakni', position: 'FWD', rating: 79 },
    { name: 'Seifeddine Jaziri', position: 'FWD', rating: 76 },
    { name: 'Elias Achouri', position: 'FWD', rating: 77 },
  ],
  eg: [
    { name: 'Mohamed El-Shenawy', position: 'GK', rating: 78 },
    { name: 'Ahmed Hegazi', position: 'DEF', rating: 77 },
    { name: 'Akram Tawfik', position: 'DEF', rating: 76 },
    { name: 'Ahmed Fatouh', position: 'DEF', rating: 76 },
    { name: 'Mohamed Abdelmonem', position: 'DEF', rating: 76 },
    { name: 'Mohamed Elneny', position: 'MID', rating: 79 },
    { name: 'Emam Ashour', position: 'MID', rating: 78 },
    { name: 'Mahmoud Trézéguet', position: 'MID', rating: 78 },
    { name: 'Mohamed Salah', position: 'FWD', rating: 89 },
    { name: 'Omar Marmoush', position: 'FWD', rating: 83 },
    { name: 'Mostafa Mohamed', position: 'FWD', rating: 78 },
  ],
  ir: [
    { name: 'Alireza Beiranvand', position: 'GK', rating: 79 },
    { name: 'Milad Mohammadi', position: 'DEF', rating: 77 },
    { name: 'Sadegh Moharrami', position: 'DEF', rating: 77 },
    { name: 'Shoja Khalilzadeh', position: 'DEF', rating: 75 },
    { name: 'Ali Gholizadeh', position: 'DEF', rating: 76 },
    { name: 'Ahmad Nourollahi', position: 'MID', rating: 78 },
    { name: 'Saman Ghoddos', position: 'MID', rating: 78 },
    { name: 'Alireza Jahanbakhsh', position: 'MID', rating: 78 },
    { name: 'Mehdi Taremi', position: 'FWD', rating: 83 },
    { name: 'Mehdi Ghayedi', position: 'FWD', rating: 76 },
    { name: 'Shahriar Moghanlou', position: 'FWD', rating: 74 },
  ],
  sn: [
    { name: 'Édouard Mendy', position: 'GK', rating: 82 },
    { name: 'Kalidou Koulibaly', position: 'DEF', rating: 85 },
    { name: 'Moussa Niakhaté', position: 'DEF', rating: 79 },
    { name: 'Krépin Diatta', position: 'DEF', rating: 79 },
    { name: 'El Hadji Malick Diouf', position: 'DEF', rating: 76 },
    { name: 'Idrissa Gana Gueye', position: 'MID', rating: 81 },
    { name: 'Pape Matar Sarr', position: 'MID', rating: 80 },
    { name: 'Habib Diarra', position: 'MID', rating: 79 },
    { name: 'Sadio Mané', position: 'FWD', rating: 85 },
    { name: 'Ismaïla Sarr', position: 'FWD', rating: 81 },
    { name: 'Nicolas Jackson', position: 'FWD', rating: 81 },
  ],
  dz: [
    { name: 'Alexandre Oukidja', position: 'GK', rating: 78 },
    { name: 'Ramy Bensebaini', position: 'DEF', rating: 82 },
    { name: 'Aïssa Mandi', position: 'DEF', rating: 78 },
    { name: 'Youcef Atal', position: 'DEF', rating: 79 },
    { name: 'Ahmed Touba', position: 'DEF', rating: 76 },
    { name: 'Ismaël Bennacer', position: 'MID', rating: 82 },
    { name: 'Houssem Aouar', position: 'MID', rating: 79 },
    { name: 'Nabil Bentaleb', position: 'MID', rating: 78 },
    { name: 'Riyad Mahrez', position: 'FWD', rating: 84 },
    { name: 'Amine Gouiri', position: 'FWD', rating: 80 },
    { name: 'Baghdad Bounedjah', position: 'FWD', rating: 76 },
  ],
  at: [
    { name: 'Patrick Pentz', position: 'GK', rating: 78 },
    { name: 'David Alaba', position: 'DEF', rating: 83 },
    { name: 'Kevin Danso', position: 'DEF', rating: 80 },
    { name: 'Philipp Lienhart', position: 'DEF', rating: 78 },
    { name: 'Alexander Prass', position: 'DEF', rating: 76 },
    { name: 'Marcel Sabitzer', position: 'MID', rating: 82 },
    { name: 'Konrad Laimer', position: 'MID', rating: 81 },
    { name: 'Nicolas Seiwald', position: 'MID', rating: 78 },
    { name: 'Michael Gregoritsch', position: 'FWD', rating: 78 },
    { name: 'Marko Arnautović', position: 'FWD', rating: 78 },
    { name: 'Patrick Wimmer', position: 'FWD', rating: 77 },
  ],
  co: [
    { name: 'Camilo Vargas', position: 'GK', rating: 79 },
    { name: 'Davinson Sánchez', position: 'DEF', rating: 79 },
    { name: 'Yerry Mina', position: 'DEF', rating: 78 },
    { name: 'Daniel Muñoz', position: 'DEF', rating: 80 },
    { name: 'Johan Mojica', position: 'DEF', rating: 77 },
    { name: 'Jefferson Lerma', position: 'MID', rating: 80 },
    { name: 'Richard Ríos', position: 'MID', rating: 81 },
    { name: 'James Rodríguez', position: 'MID', rating: 82 },
    { name: 'Luis Díaz', position: 'FWD', rating: 87 },
    { name: 'Jhon Durán', position: 'FWD', rating: 82 },
    { name: 'Jhon Arias', position: 'FWD', rating: 79 },
  ],
  gh: [
    { name: 'Lawrence Ati-Zigi', position: 'GK', rating: 78 },
    { name: 'Mohammed Salisu', position: 'DEF', rating: 80 },
    { name: 'Alidu Seidu', position: 'DEF', rating: 77 },
    { name: 'Denis Odoi', position: 'DEF', rating: 76 },
    { name: 'Gideon Mensah', position: 'DEF', rating: 76 },
    { name: 'Thomas Partey', position: 'MID', rating: 82 },
    { name: 'Iddrisu Baba', position: 'MID', rating: 77 },
    { name: 'Mohammed Kudus', position: 'MID', rating: 85 },
    { name: 'Jordan Ayew', position: 'FWD', rating: 78 },
    { name: 'Antoine Semenyo', position: 'FWD', rating: 80 },
    { name: 'Ernest Nuamah', position: 'FWD', rating: 79 },
  ],
  sa: [
    { name: 'Nawaf Al-Aqidi', position: 'GK', rating: 78 },
    { name: 'Ali Al-Bulaihi', position: 'DEF', rating: 76 },
    { name: 'Abdulelah Al-Amri', position: 'DEF', rating: 76 },
    { name: 'Saud Abdulhamid', position: 'DEF', rating: 77 },
    { name: 'Sultan Al-Ghannam', position: 'DEF', rating: 75 },
    { name: 'Mohammed Kanno', position: 'MID', rating: 78 },
    { name: 'Salman Al-Faraj', position: 'MID', rating: 76 },
    { name: 'Nasser Al-Dawsari', position: 'MID', rating: 76 },
    { name: 'Salem Al-Dawsari', position: 'FWD', rating: 81 },
    { name: 'Firas Al-Buraikan', position: 'FWD', rating: 77 },
    { name: 'Abdullah Al-Hamdan', position: 'FWD', rating: 75 },
  ],
  za: [
    { name: 'Ronwen Williams', position: 'GK', rating: 78 },
    { name: 'Mothobi Mvala', position: 'DEF', rating: 76 },
    { name: 'Siyabonga Ngezana', position: 'DEF', rating: 76 },
    { name: 'Aubrey Modiba', position: 'DEF', rating: 75 },
    { name: 'Thapelo Morena', position: 'DEF', rating: 75 },
    { name: 'Teboho Mokoena', position: 'MID', rating: 78 },
    { name: 'Themba Zwane', position: 'MID', rating: 79 },
    { name: 'Sphephelo Sithole', position: 'MID', rating: 75 },
    { name: 'Percy Tau', position: 'FWD', rating: 79 },
    { name: 'Lyle Foster', position: 'FWD', rating: 78 },
    { name: 'Evidence Makgopa', position: 'FWD', rating: 75 },
  ],
  pl: [
    { name: 'Wojciech Szczęsny', position: 'GK', rating: 82 },
    { name: 'Kamil Glik', position: 'DEF', rating: 76 },
    { name: 'Jakub Kiwior', position: 'DEF', rating: 80 },
    { name: 'Jan Bednarek', position: 'DEF', rating: 78 },
    { name: 'Przemysław Frankowski', position: 'DEF', rating: 77 },
    { name: 'Piotr Zieliński', position: 'MID', rating: 82 },
    { name: 'Nicola Zalewski', position: 'MID', rating: 78 },
    { name: 'Sebastian Szymański', position: 'MID', rating: 79 },
    { name: 'Robert Lewandowski', position: 'FWD', rating: 87 },
    { name: 'Krzysztof Piątek', position: 'FWD', rating: 76 },
    { name: 'Arkadiusz Milik', position: 'FWD', rating: 78 },
  ],
  dk: [
    { name: 'Kasper Schmeichel', position: 'GK', rating: 81 },
    { name: 'Andreas Christensen', position: 'DEF', rating: 82 },
    { name: 'Joachim Andersen', position: 'DEF', rating: 81 },
    { name: 'Simon Kjær', position: 'DEF', rating: 78 },
    { name: 'Joakim Mæhle', position: 'DEF', rating: 78 },
    { name: 'Pierre-Emile Højbjerg', position: 'MID', rating: 83 },
    { name: 'Christian Eriksen', position: 'MID', rating: 84 },
    { name: 'Mikkel Damsgaard', position: 'MID', rating: 80 },
    { name: 'Rasmus Højlund', position: 'FWD', rating: 83 },
    { name: 'Jonas Wind', position: 'FWD', rating: 78 },
    { name: 'Andreas Skov Olsen', position: 'FWD', rating: 78 },
  ],
  'gb-wls': [
    { name: 'Wayne Hennessey', position: 'GK', rating: 76 },
    { name: 'Ben Davies', position: 'DEF', rating: 78 },
    { name: 'Chris Mepham', position: 'DEF', rating: 76 },
    { name: 'Neco Williams', position: 'DEF', rating: 78 },
    { name: 'Connor Roberts', position: 'DEF', rating: 76 },
    { name: 'Aaron Ramsey', position: 'MID', rating: 82 },
    { name: 'Joe Allen', position: 'MID', rating: 76 },
    { name: 'Ethan Ampadu', position: 'MID', rating: 79 },
    { name: 'Gareth Bale', position: 'FWD', rating: 83 },
    { name: 'Daniel James', position: 'FWD', rating: 78 },
    { name: 'Kieffer Moore', position: 'FWD', rating: 76 },
  ],
  cr: [
    { name: 'Keylor Navas', position: 'GK', rating: 82 },
    { name: 'Óscar Duarte', position: 'DEF', rating: 76 },
    { name: 'Francisco Calvo', position: 'DEF', rating: 76 },
    { name: 'Kendall Waston', position: 'DEF', rating: 76 },
    { name: 'Ronald Matarrita', position: 'DEF', rating: 77 },
    { name: 'Yeltsin Tejeda', position: 'MID', rating: 76 },
    { name: 'Celso Borges', position: 'MID', rating: 75 },
    { name: 'Anthony Contreras', position: 'MID', rating: 75 },
    { name: 'Joel Campbell', position: 'FWD', rating: 78 },
    { name: 'Johan Venegas', position: 'FWD', rating: 75 },
    { name: 'Bryan Ruiz', position: 'FWD', rating: 76 },
  ],
  rs: [
    { name: 'Vanja Milinković-Savić', position: 'GK', rating: 80 },
    { name: 'Nikola Milenković', position: 'DEF', rating: 82 },
    { name: 'Strahinja Pavlović', position: 'DEF', rating: 80 },
    { name: 'Srđan Babić', position: 'DEF', rating: 76 },
    { name: 'Andrija Živković', position: 'DEF', rating: 78 },
    { name: 'Sergej Milinković-Savić', position: 'MID', rating: 85 },
    { name: 'Nemanja Gudelj', position: 'MID', rating: 77 },
    { name: 'Filip Kostić', position: 'MID', rating: 81 },
    { name: 'Dušan Vlahović', position: 'FWD', rating: 85 },
    { name: 'Aleksandar Mitrović', position: 'FWD', rating: 82 },
    { name: 'Dušan Tadić', position: 'FWD', rating: 80 },
  ],
  cm: [
    { name: 'André Onana', position: 'GK', rating: 82 },
    { name: 'Nicolas Nkoulou', position: 'DEF', rating: 76 },
    { name: 'Jean-Charles Castelletto', position: 'DEF', rating: 77 },
    { name: 'Collins Fai', position: 'DEF', rating: 75 },
    { name: 'Christopher Wooh', position: 'DEF', rating: 76 },
    { name: 'André-Frank Zambo Anguissa', position: 'MID', rating: 83 },
    { name: 'Martin Hongla', position: 'MID', rating: 76 },
    { name: 'Olivier Ntcham', position: 'MID', rating: 76 },
    { name: 'Vincent Aboubakar', position: 'FWD', rating: 79 },
    { name: 'Bryan Mbeumo', position: 'FWD', rating: 84 },
    { name: 'Karl Toko Ekambi', position: 'FWD', rating: 78 },
  ],
  qa: [
    { name: 'Meshaal Barsham', position: 'GK', rating: 77 },
    { name: 'Boualem Khoukhi', position: 'DEF', rating: 76 },
    { name: 'Pedro Miguel', position: 'DEF', rating: 76 },
    { name: 'Mohammed Waad', position: 'DEF', rating: 74 },
    { name: 'Homam Ahmed', position: 'DEF', rating: 74 },
    { name: 'Karim Boudiaf', position: 'MID', rating: 76 },
    { name: 'Abdulaziz Hatem', position: 'MID', rating: 76 },
    { name: 'Ismail Mohamad', position: 'MID', rating: 75 },
    { name: 'Hassan Al-Haydos', position: 'FWD', rating: 78 },
    { name: 'Akram Afif', position: 'FWD', rating: 81 },
    { name: 'Almoez Ali', position: 'FWD', rating: 79 },
  ],
  nz: [
    { name: 'Oliver Sail', position: 'GK', rating: 75 },
    { name: 'Michael Boxall', position: 'DEF', rating: 75 },
    { name: 'Liberato Cacace', position: 'DEF', rating: 78 },
    { name: 'Tim Payne', position: 'DEF', rating: 74 },
    { name: 'Bill Tuiloma', position: 'DEF', rating: 75 },
    { name: 'Joe Bell', position: 'MID', rating: 76 },
    { name: 'Callum McCowatt', position: 'MID', rating: 74 },
    { name: 'Sarpreet Singh', position: 'MID', rating: 76 },
    { name: 'Chris Wood', position: 'FWD', rating: 81 },
    { name: 'Ben Waine', position: 'FWD', rating: 76 },
    { name: 'Logan Rogerson', position: 'FWD', rating: 75 },
  ],
  cd: [
    { name: 'Lionel Mpasi', position: 'GK', rating: 76 },
    { name: 'Chancel Mbemba', position: 'DEF', rating: 80 },
    { name: 'Christian Luyindama', position: 'DEF', rating: 76 },
    { name: 'Arthur Masuaku', position: 'DEF', rating: 77 },
    { name: 'Aaron Tshibola', position: 'DEF', rating: 74 },
    { name: 'Samuel Moutoussamy', position: 'MID', rating: 77 },
    { name: 'Gaël Kakuta', position: 'MID', rating: 78 },
    { name: 'Silas Katompa Mvumpa', position: 'MID', rating: 79 },
    { name: 'Cédric Bakambu', position: 'FWD', rating: 77 },
    { name: 'Yannick Bolasie', position: 'FWD', rating: 74 },
    { name: 'Meschack Elia', position: 'FWD', rating: 76 },
  ],
  uz: [
    { name: 'Utkir Yusupov', position: 'GK', rating: 75 },
    { name: 'Abduqodir Khusanov', position: 'DEF', rating: 80 },
    { name: 'Sherzod Nasrullaev', position: 'DEF', rating: 75 },
    { name: 'Ruslanbek Jiyanov', position: 'DEF', rating: 74 },
    { name: 'Sardor Sabirkhodjaev', position: 'DEF', rating: 74 },
    { name: 'Azizbek Turgunboev', position: 'MID', rating: 76 },
    { name: 'Marufjon Yoqubov', position: 'MID', rating: 74 },
    { name: 'Abbosbek Fayzullaev', position: 'MID', rating: 79 },
    { name: 'Eldor Shomurodov', position: 'FWD', rating: 79 },
    { name: 'Jasur Yakhshiboev', position: 'FWD', rating: 76 },
    { name: 'Otabek Shukurov', position: 'FWD', rating: 74 },
  ],
  jo: [
    { name: 'Yazeed Abulaila', position: 'GK', rating: 75 },
    { name: 'Anas Bani Yaseen', position: 'DEF', rating: 76 },
    { name: 'Salem Al-Ajalin', position: 'DEF', rating: 75 },
    { name: 'Mohammad Abu Taha', position: 'DEF', rating: 74 },
    { name: 'Yazan Naimat', position: 'DEF', rating: 74 },
    { name: 'Ihsan Haddad', position: 'MID', rating: 76 },
    { name: 'Baha Faisal', position: 'MID', rating: 75 },
    { name: 'Noor Al-Rawabdeh', position: 'MID', rating: 75 },
    { name: 'Musa Al-Taamari', position: 'FWD', rating: 80 },
    { name: 'Ali Olwan', position: 'FWD', rating: 76 },
    { name: 'Yazan Al-Naimat', position: 'FWD', rating: 76 },
  ],
  iq: [
    { name: 'Fahad Talib', position: 'GK', rating: 75 },
    { name: 'Rebin Sulaka', position: 'DEF', rating: 75 },
    { name: 'Merchas Doski', position: 'DEF', rating: 75 },
    { name: 'Zaid Tahseen', position: 'DEF', rating: 74 },
    { name: 'Ahmed Maknzi', position: 'DEF', rating: 74 },
    { name: 'Amir Al-Ammari', position: 'MID', rating: 76 },
    { name: 'Ali Jasim', position: 'MID', rating: 75 },
    { name: 'Youssef Al-Amin', position: 'MID', rating: 75 },
    { name: 'Ayman Hussein', position: 'FWD', rating: 76 },
    { name: 'Mohanad Ali', position: 'FWD', rating: 75 },
    { name: 'Hussein Ali', position: 'FWD', rating: 74 },
  ],
  pa: [
    { name: 'Orlando Mosquera', position: 'GK', rating: 76 },
    { name: 'Fidel Escobar', position: 'DEF', rating: 76 },
    { name: 'Eric Davis', position: 'DEF', rating: 76 },
    { name: 'Michael Amir Murillo', position: 'DEF', rating: 78 },
    { name: 'César Blackman', position: 'DEF', rating: 74 },
    { name: 'Adalberto Carrasquilla', position: 'MID', rating: 77 },
    { name: 'José Luis Rodríguez', position: 'MID', rating: 76 },
    { name: 'Ismael Díaz', position: 'MID', rating: 76 },
    { name: 'Cecilio Waterman', position: 'FWD', rating: 77 },
    { name: 'Rolando Blackburn', position: 'FWD', rating: 76 },
    { name: 'Josimar Alcocer', position: 'FWD', rating: 74 },
  ],
  ht: [
    { name: 'Josué Duverger', position: 'GK', rating: 73 },
    { name: 'Carlens Arcus', position: 'DEF', rating: 75 },
    { name: 'Ricardo Adé', position: 'DEF', rating: 74 },
    { name: 'Steven Moreira', position: 'DEF', rating: 75 },
    { name: 'Bryan Alceus', position: 'DEF', rating: 74 },
    { name: 'Djimy Alexis', position: 'MID', rating: 75 },
    { name: 'Danley Jean Jacques', position: 'MID', rating: 74 },
    { name: 'Frantzdy Pierrot', position: 'MID', rating: 75 },
    { name: 'Duckens Nazon', position: 'FWD', rating: 77 },
    { name: 'Ruben Providence', position: 'FWD', rating: 74 },
    { name: 'Garven Metusala', position: 'FWD', rating: 74 },
  ],
  ba: [
    { name: 'Nikola Vasilj', position: 'GK', rating: 78 },
    { name: 'Toni Šunjić', position: 'DEF', rating: 77 },
    { name: 'Anel Ahmedhodžić', position: 'DEF', rating: 79 },
    { name: 'Sead Kolašinac', position: 'DEF', rating: 77 },
    { name: 'Amar Dedić', position: 'DEF', rating: 77 },
    { name: 'Rade Krunić', position: 'MID', rating: 78 },
    { name: 'Amer Gojak', position: 'MID', rating: 76 },
    { name: 'Ajdin Hasić', position: 'MID', rating: 75 },
    { name: 'Edin Džeko', position: 'FWD', rating: 82 },
    { name: 'Amar Rahmanović', position: 'FWD', rating: 76 },
    { name: 'Benjamin Tahirović', position: 'FWD', rating: 76 },
  ],
  cw: [
    { name: 'Eloy Room', position: 'GK', rating: 77 },
    { name: 'Cuco Martina', position: 'DEF', rating: 77 },
    { name: 'Darryl Lachman', position: 'DEF', rating: 75 },
    { name: 'Gino van Kessel', position: 'DEF', rating: 74 },
    { name: 'Elson Hooi', position: 'DEF', rating: 74 },
    { name: 'Juninho Bacuna', position: 'MID', rating: 78 },
    { name: 'Leandro Bacuna', position: 'MID', rating: 78 },
    { name: 'Godfried Roemeratoe', position: 'MID', rating: 75 },
    { name: 'Tahith Chong', position: 'FWD', rating: 79 },
    { name: 'Charlison Benschop', position: 'FWD', rating: 76 },
    { name: 'Rangelo Janga', position: 'FWD', rating: 75 },
  ],
};

// ============================================================
// TRANSFER MARKET — real star players, big price tags. Seeded once
// as free agents with a "cost" field; /player sign deducts coins for
// these instead of being free like custom-made players.
// ============================================================
const STAR_PLAYERS = [
  { name: 'Jude Bellingham', position: 'MID', rating: 90, cost: 250000000 },
  { name: 'Kylian Mbappé', position: 'FWD', rating: 93, cost: 300000000 },
  { name: 'Erling Haaland', position: 'FWD', rating: 92, cost: 280000000 },
  { name: 'Bukayo Saka', position: 'FWD', rating: 88, cost: 200000000 },
  { name: 'Jamal Musiala', position: 'MID', rating: 89, cost: 220000000 },
  { name: 'Pedri', position: 'MID', rating: 87, cost: 180000000 },
  { name: 'Neymar Jr', position: 'FWD', rating: 88, cost: 150000000 },
  { name: 'Lionel Messi', position: 'FWD', rating: 90, cost: 100000000 },
  { name: 'Cristiano Ronaldo', position: 'FWD', rating: 85, cost: 90000000 },
  { name: 'Vinícius Júnior', position: 'FWD', rating: 91, cost: 260000000 },
];
// Fallback for countries without a verified real roster — clearly
// fictional names (never a real athlete's name) so nobody gets falsely
// attributed to a national team without confirmation.
const GENERIC_FIRST_NAMES = ['Alex', 'Sam', 'Jordan', 'Chris', 'Kai', 'Milo', 'Theo', 'Luca', 'Nico', 'Ezra', 'Omar', 'Iker', 'Rafa', 'Tomas', 'Diego'];
const GENERIC_LAST_NAMES = ['Rivera', 'Novak', 'Ferreira', 'Kowalski', 'Haddad', 'Larsen', 'Osei', 'Tanaka', 'Silva', 'Costa', 'Petrov', 'Cruz', 'Adeyemi', 'Moreau', 'Sato'];
function generateGenericSquad() {
  const positions = ['GK', 'DEF', 'DEF', 'DEF', 'DEF', 'MID', 'MID', 'MID', 'FWD', 'FWD', 'FWD'];
  return positions.map((position) => ({
    name: `${GENERIC_FIRST_NAMES[Math.floor(Math.random() * GENERIC_FIRST_NAMES.length)]} ${GENERIC_LAST_NAMES[Math.floor(Math.random() * GENERIC_LAST_NAMES.length)]}`,
    position,
    rating: 60 + Math.floor(Math.random() * 26),
  }));
}
function getDefaultSquad(countryCode) {
  return DEFAULT_SQUADS[countryCode] || generateGenericSquad();
}

// ============================================================
// AI OPPONENTS — a one-off generated team to play against when no real
// opponent is given. Always a real national team (never a club or a made
// up name), picked from a pool graded by the same FIFA ranking used for
// match strength, so the difficulty actually means something: Legendary
// draws from the very best ranked nations (Morocco etc.), Hard from a
// clear step below (Italy etc.), Medium from the rest of the ranked 30,
// and Easy from everyone outside the ranking. A country already taken by
// a real player in this server is never picked.
// ============================================================
// Pools are computed live (not fixed at startup) since the world ranking
// can now actually shift during play (see "protectTopRankTeam" below) —
// a Legendary AI should always be drawn from whoever's ACTUALLY ranked
// 1-10 right now, not whoever was on top when the bot started.
const AI_DIFFICULTY_META = {
  easy: { label: 'Easy', min: 48, max: 64 },
  medium: { label: 'Medium', min: 62, max: 78 },
  hard: { label: 'Hard', min: 75, max: 88 },
  legendary: { label: 'Legendary', min: 86, max: 98 },
};
function getLiveRankedCodesSorted() {
  ensureLiveRanking();
  return Object.keys(data.liveRanking).sort((a, b) => data.liveRanking[a] - data.liveRanking[b]);
}
function getAIDifficultyPool(difficultyKey) {
  const sorted = getLiveRankedCodesSorted();
  if (difficultyKey === 'legendary') return sorted.slice(0, 10); // ranks 1-10
  if (difficultyKey === 'hard') return sorted.slice(10, 20); // ranks 11-20
  if (difficultyKey === 'medium') return sorted.slice(20, 30); // ranks 21-30
  return COUNTRIES.map((c) => c.code).filter((code) => !(code in data.liveRanking)); // easy: unranked
}
function generateAISquad(min, max) {
  const positions = ['GK', 'DEF', 'DEF', 'DEF', 'DEF', 'MID', 'MID', 'MID', 'FWD', 'FWD', 'FWD'];
  return positions.map((position) => ({
    name: `${GENERIC_FIRST_NAMES[Math.floor(Math.random() * GENERIC_FIRST_NAMES.length)]} ${GENERIC_LAST_NAMES[Math.floor(Math.random() * GENERIC_LAST_NAMES.length)]}`,
    position,
    rating: min + Math.floor(Math.random() * (max - min + 1)),
  }));
}
// Picks a country from the given pool that nobody in this server currently
// holds, falling back to the full country list, and as an absolute last
// resort just reusing a pool entry (cosmetic only — still harmless).
// AI teams also count as "holding" their country: isCountryTaken only
// looks for real server members, and an AI id isn't a member, so without
// this check every AI spawned in one go could land on the same country
// (e.g. two Egypts in one tournament).
async function pickAvailableCountryCode(pool, guild) {
  const gid = guild?.id || null;
  const heldByAI = new Set(
    Object.entries(data.teams).filter(([id, t]) => id.startsWith('ai-') && (t.guildId || null) === gid).map(([, t]) => t.code),
  );
  for (const code of shuffle(pool)) {
    if (!heldByAI.has(code) && !(await isCountryTaken(code, guild, null))) return code;
  }
  for (const code of shuffle(COUNTRIES.map((c) => c.code))) {
    if (!heldByAI.has(code) && !(await isCountryTaken(code, guild, null))) return code;
  }
  return pool[0] || COUNTRIES[0].code;
}
// Creates a throwaway team + squad in `data`, keyed by a synthetic id that
// never collides with a real Discord user id, so the existing match engine
// (which only knows about "team ids") can play against it unmodified.
async function spawnAIOpponent(difficultyKey, guild) {
  const key = AI_DIFFICULTY_META[difficultyKey] ? difficultyKey : 'medium';
  const meta = AI_DIFFICULTY_META[key];
  const pool = getAIDifficultyPool(key);
  const code = await pickAvailableCountryCode(pool, guild);
  const country = COUNTRIES.find((c) => c.code === code);
  const aiId = `ai-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  // Use the real starting XI when one's on file (most ranked nations have
  // one) so a "Legendary" Morocco actually fields Hakimi, Bounou, etc.;
  // otherwise fall back to a generated squad scaled to the difficulty.
  const roster = DEFAULT_SQUADS[code] || generateAISquad(meta.min, meta.max);
  const squad = [];
  for (const p of roster) {
    const id = makePlayerId(p.name);
    data.players[id] = { id, name: p.name, position: p.position, rating: p.rating, ownerId: aiId };
    squad.push(id);
  }
  data.teams[aiId] = { code, name: `${country.name} (AI — ${meta.label})`, wins: 0, draws: 0, losses: 0, trophies: 0, squad, guildId: guild?.id || null };
  return aiId;
}
// Removes the throwaway team/players/coins afterward so AI opponents never
// clutter the leaderboard, free-agent pool, or data file long-term.
function despawnAIOpponent(aiId) {
  const team = data.teams[aiId];
  if (team?.squad) for (const id of team.squad) delete data.players[id];
  delete data.teams[aiId];
  delete data.coins[aiId];
}

function seedStarPlayers() {
  if (data.starPlayersSeeded) return;
  for (const p of STAR_PLAYERS) {
    const id = makePlayerId(p.name);
    data.players[id] = { id, name: p.name, position: p.position, rating: p.rating, cost: p.cost, ownerId: null };
  }
  data.starPlayersSeeded = true;
  saveData(data);
}

// ============================================================
// MATCH ENGINE — goal generation, scorer commentary, animation
// ============================================================
const GOAL_WEIGHTS = [0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3, 3, 4, 5];
function baseGoalCount() { return GOAL_WEIGHTS[Math.floor(Math.random() * GOAL_WEIGHTS.length)]; }

function applyBoostsToGoals(userId, goals) {
  const boosts = getBoosts(userId);
  let result = goals;
  if (boosts.starStriker) { result += 1; delete boosts.starStriker; }
  if (boosts.luckyCharm) { result += 1; delete boosts.luckyCharm; }
  return result;
}
function applyOpponentReduction(userId, goals) {
  const boosts = getBoosts(userId);
  let result = goals;
  if (boosts.ironWall) { result = Math.max(0, result - 1); delete boosts.ironWall; }
  return result;
}

// Skews the goal count toward the stronger side without making weaker
// teams hopeless — a big gap in strength (e.g. a top-5 ranked nation vs an
// unranked one) gives a good chance of a bonus goal, and a decent chance of
// knocking one off the weaker side, but it's all probabilistic so upsets
// can still happen.
// Top-5 sides crush the smaller nations: when a top-5 team meets someone
// outside the top 15 (or unranked), most of the time it's a proper
// hammering — 4-0, 6-0, 7-2 — not a narrow win. Applied to the raw score
// BEFORE the match events are generated so goals and highlights match.
const DOMINANCE_CHANCE = 0.88;
const DOMINANT_WINNER_GOALS = [4, 4, 5, 5, 6, 6, 7];
const DOMINANT_LOSER_GOALS = [0, 0, 0, 0, 1, 1, 2];
function isDominantOver(team, opp) {
  const r = opponentLiveRank(team?.code);
  if (r == null || r > 5) return false;
  const o = opponentLiveRank(opp?.code);
  return o == null || o > 15;
}
function applyDominanceGoals(teamA, teamB, goalsA, goalsB) {
  const aDom = isDominantOver(teamA, teamB), bDom = isDominantOver(teamB, teamA);
  if (aDom === bDom || Math.random() > DOMINANCE_CHANCE) return [goalsA, goalsB];
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const w = Math.max(pick(DOMINANT_WINNER_GOALS), (aDom ? goalsA : goalsB));
  const l = Math.min(pick(DOMINANT_LOSER_GOALS), w - 3, (aDom ? goalsB : goalsA) + 1);
  return aDom ? [w, Math.max(0, l)] : [Math.max(0, l), w];
}
function applyStrengthToGoals(goals, myStrength, oppStrength) {
  const diff = myStrength - oppStrength;
  let result = goals;
  if (diff > 0 && Math.random() < Math.min(0.65, diff / 55)) result += 1;
  if (diff < 0 && Math.random() < Math.min(0.55, -diff / 65)) result = Math.max(0, result - 1);
  return result;
}

function pickScorer(squadPlayers, teamName) {
  const outfield = squadPlayers.filter((p) => p.position !== 'GK');
  const pool = outfield.length ? outfield : squadPlayers;
  if (pool.length === 0) return `A ${teamName} player`;
  return pool[Math.floor(Math.random() * pool.length)].name;
}
function pickGoalkeeper(squadPlayers, teamName) {
  const gk = squadPlayers.find((p) => p.position === 'GK');
  return gk ? gk.name : `The ${teamName} keeper`;
}
function pickDefender(squadPlayers, teamName) {
  const defs = squadPlayers.filter((p) => p.position === 'DEF' || p.position === 'MID');
  const pool = defs.length ? defs : squadPlayers;
  if (pool.length === 0) return `A ${teamName} defender`;
  return pool[Math.floor(Math.random() * pool.length)].name;
}

function generateGoalEvents(goalCount, squadPlayers, teamName, side, oppSquad, oppTeamName) {
  const events = [];
  for (let i = 0; i < goalCount; i++) {
    const isPenalty = Math.random() < 0.15;
    const isStoppage = Math.random() < 0.15;
    const minute = isStoppage ? 90 + Math.floor(Math.random() * 8) + 1 : Math.floor(Math.random() * 90) + 1;
    const scorer = pickScorer(squadPlayers, teamName);
    if (isPenalty) {
      // VAR review precedes the penalty goal, same minute, added first so it commentates before the goal
      events.push({ minute, side, type: 'var_penalty_awarded', player: scorer, foulBy: pickDefender(oppSquad, oppTeamName) });
    }
    events.push({ minute, side, type: 'goal', player: scorer, isPenalty });
  }
  return events;
}

// Extra time (91'-105', 106'-120') sees fewer goals than a normal 45 — weighted low
const ET_GOAL_WEIGHTS = [0, 0, 0, 0, 0, 1, 1, 2];
function extraTimeGoalCount() { return ET_GOAL_WEIGHTS[Math.floor(Math.random() * ET_GOAL_WEIGHTS.length)]; }
function generateExtraTimeGoalEvents(goalCount, squadPlayers, teamName, side, oppSquad, oppTeamName, minMinute, maxMinute) {
  const events = [];
  for (let i = 0; i < goalCount; i++) {
    const minute = minMinute + Math.floor(Math.random() * (maxMinute - minMinute + 1));
    const isPenalty = Math.random() < 0.15;
    const scorer = pickScorer(squadPlayers, teamName);
    if (isPenalty) {
      events.push({ minute, side, type: 'var_penalty_awarded', player: scorer, foulBy: pickDefender(oppSquad, oppTeamName), et: true });
    }
    events.push({ minute, side, type: 'goal', player: scorer, isPenalty, et: true });
  }
  return events;
}
function generateFlavorEvents(squadA, squadB, teamAName, teamBName) {
  const events = [];
  const flavorCount = 3 + Math.floor(Math.random() * 3);
  for (let i = 0; i < flavorCount; i++) {
    const minute = Math.floor(Math.random() * 90) + 1;
    const side = Math.random() < 0.5 ? 'A' : 'B';
    const squad = side === 'A' ? squadA : squadB;
    const teamName = side === 'A' ? teamAName : teamBName;
    const oppSquad = side === 'A' ? squadB : squadA;
    const oppTeamName = side === 'A' ? teamBName : teamAName;
    const roll = Math.random();
    if (roll < 0.3) {
      events.push({ minute, side, type: 'save', player: pickScorer(squad, teamName), gk: pickGoalkeeper(oppSquad, oppTeamName) });
    } else if (roll < 0.48) {
      events.push({ minute, side, type: 'card', player: pickScorer(squad, teamName), card: Math.random() < 0.15 ? 'red' : 'yellow' });
    } else if (roll < 0.62) {
      events.push({ minute, side, type: 'foul', player: pickDefender(oppSquad, oppTeamName), against: pickScorer(squad, teamName) });
    } else if (roll < 0.74) {
      // VAR checks a penalty shout but it's not given
      events.push({ minute, side, type: 'var_no_penalty', player: pickScorer(squad, teamName) });
    } else if (roll < 0.86) {
      // VAR gives the penalty, but it's missed or saved — doesn't change the score
      const outcome = Math.random() < 0.5 ? 'saved' : 'missed';
      events.push({ minute, side, type: 'var_penalty_missed', player: pickScorer(squad, teamName), gk: pickGoalkeeper(oppSquad, oppTeamName), outcome });
    } else if (squad.length > 1) {
      // Injury — the player goes off and a substitute comes on in their place
      // for the rest of the match (they can be picked for goals/saves/etc.
      // from here on, the injured player can't).
      const idx = Math.floor(Math.random() * squad.length);
      const injured = squad[idx];
      const sub = { name: `${injured.position} Substitute`, position: injured.position, rating: Math.max(55, (injured.rating || 70) - 5) };
      squad.splice(idx, 1, sub);
      events.push({ minute, side, type: 'injury', player: injured.name, sub: sub.name });
    } else {
      events.push({ minute, side, type: 'card', player: pickScorer(squad, teamName), card: 'yellow' });
    }
  }
  return events;
}

function formatMinute(minute) {
  if (minute > 90) return `90+${minute - 90}'`;
  return `${minute}'`;
}
function commentaryLine(ev) {
  const minStr = ev.et ? `${ev.minute}' (ET)` : formatMinute(ev.minute);
  if (ev.type === 'goal') {
    return `⚽ ${minStr} — **${ev.player}** rushes through, dribbles past the defense and SCORES${ev.isPenalty ? ' from the spot' : ''}!`;
  }
  if (ev.type === 'save') {
    return `🧤 ${minStr} — **${ev.player}** shoots... but it's saved brilliantly by **${ev.gk}**!`;
  }
  if (ev.type === 'foul') {
    return `🟨 ${minStr} — **${ev.player}** brings down **${ev.against}** — foul given.`;
  }
  if (ev.type === 'var_penalty_awarded') {
    return `📺 ${minStr} — **${ev.foulBy}** fouls **${ev.player}** in the box! Referee is called to the monitor...\n🟢 VAR confirms it — PENALTY AWARDED!`;
  }
  if (ev.type === 'var_no_penalty') {
    return `📺 ${minStr} — Shouts for a penalty as **${ev.player}** goes down in the box...\n🔴 VAR review: no infringement, play continues.`;
  }
  if (ev.type === 'var_penalty_missed') {
    return `📺 ${minStr} — Penalty awarded to **${ev.player}**'s side after a VAR review!\n${ev.outcome === 'saved' ? `🧤 The spot-kick is saved by **${ev.gk}**!` : '❌ The penalty goes wide — missed!'}`;
  }
  if (ev.type === 'injury') {
    return `🤕 ${minStr} — **${ev.player}** goes down injured and has to be helped off... **${ev.sub}** comes on to replace them.`;
  }
  return `${ev.card === 'red' ? '🟥' : '🟨'} ${minStr} — **${ev.player}** is shown a ${ev.card} card.`;
}

// Sends a commentary line; goals and saves get a gif attached and a
// scorer credit toward the all-time Golden Boot / Ballon d'Or tallies.
async function sendEventLine(channel, ev, scoreLine) {
  const text = commentaryLine(ev) + (scoreLine ? `\n${scoreLine}` : '');
  if (ev.type === 'goal') recordGoal(ev.player);

  // Goals and saves normally go out as an embed with a gif attached. The
  // gif links are old giphy.com IDs that can go dead over time, and if
  // that embed send throws for ANY reason (dead link, rate limit, a
  // permissions blip), this used to swallow the whole event silently —
  // which is exactly why goals could go missing from the match log while
  // plain-text lines (cards, fouls, VAR) kept showing up fine, since those
  // don't depend on an external image at all. Now: if the gif embed fails,
  // we immediately retry as a plain-text line instead of just dropping it,
  // so the goal itself is never silently lost even if the gif is.
  if (ev.type === 'goal' || ev.type === 'save') {
    const gifList = ev.type === 'goal' ? GOAL_GIFS : SAVE_GIFS;
    const color = ev.type === 'goal' ? 0x2ecc71 : 0x3498db;
    try {
      await channel.send({ embeds: [new EmbedBuilder().setDescription(text).setImage(randomGif(gifList)).setColor(color)] });
      return;
    } catch (err) {
      console.error(`sendEventLine: gif embed failed for a ${ev.type}, retrying as plain text:`, err);
      try {
        await channel.send(text);
      } catch (err2) {
        console.error('sendEventLine: plain-text retry also failed, continuing match:', err2);
      }
      return;
    }
  }

  try {
    await channel.send(text);
  } catch (err) {
    console.error('sendEventLine failed, continuing match:', err);
  }
}

// Groups scorers by player for the final result screen, e.g. "K. Mbappé 48', 66'"
function formatScorerList(goalEvents) {
  const byPlayer = {};
  for (const ev of goalEvents) {
    if (ev.type !== 'goal') continue; // skip the paired VAR narrative entries, only count real goals
    byPlayer[ev.player] = byPlayer[ev.player] || [];
    byPlayer[ev.player].push(`${formatMinute(ev.minute)}${ev.isPenalty ? ' (P)' : ''}`);
  }
  const lines = Object.entries(byPlayer).map(([player, mins]) => `${player} ${mins.join(', ')}`);
  return lines.length ? lines.join('\n') : '—';
}

// ============================================================
// HALF-TIME TRAINING WINDOW — a button each for TEAM A / TEAM B.
// Every click (10s cooldown per user) banks one "training point" for
// that side. More training points = more rolls at a bonus goal for
// the second half (see computeTrainingBonusGoals below).
// ============================================================
const HALF_TIME_BASE_MS = 25 * 1000; // 25 second core break
function computeTrainingBonusGoals(trainingCount) {
  // one bonus-goal "roll" per 3 training points banked, 40% each, capped at +2 goals
  let bonus = 0;
  const rolls = Math.floor(trainingCount / 3);
  for (let i = 0; i < rolls && bonus < 2; i++) {
    if (Math.random() < 0.4) bonus++;
  }
  return bonus;
}

async function runHalfTimeTraining(channel, teamA, teamB, runningA, runningB, teamAId, teamBId) {
  const addedSeconds = 5 + Math.floor(Math.random() * 11); // +5 to +15s added time
  const totalMs = HALF_TIME_BASE_MS + addedSeconds * 1000;
  const matchToken = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`train_A_${matchToken}`).setLabel(`🏋️ Train ${teamA.name}`).setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`train_B_${matchToken}`).setLabel(`🏋️ Train ${teamB.name}`).setStyle(ButtonStyle.Danger),
  );

  const halfTimeMsg = await channel.send({
    embeds: [new EmbedBuilder().setTitle('🟡 Half-Time')
      .setDescription(
        `**${teamA.name}** ${runningA} - ${runningB} **${teamB.name}**\n\n` +
        `⏱️ Added time for the break: **+${addedSeconds}s** (total break: ${Math.round(totalMs / 1000)}s)\n` +
        `Hit the buttons below to train your squad — every training rep improves that team's odds of a bonus goal in the second half! (10s cooldown per person)`
      )
      .setColor(0xf1c40f)],
    components: [row],
  });

  const trainingCounts = { A: 0, B: 0 };
  const lastClick = new Map(); // userId -> timestamp

  const collector = halfTimeMsg.createMessageComponentCollector({ componentType: ComponentType.Button, time: totalMs });
  collector.on('collect', async (btn) => {
    const side = btn.customId.startsWith('train_A_') ? 'A' : 'B';
    const ownerId = side === 'A' ? teamAId : teamBId;
    if (btn.user.id !== ownerId) {
      await btn.reply({ content: `🚫 Only the ${side === 'A' ? teamA.name : teamB.name} manager can train this team!`, ephemeral: true }).catch(() => {});
      return;
    }
    const now = Date.now();
    const last = lastClick.get(btn.user.id) || 0;
    if (now - last < 10 * 1000) {
      const waitSec = Math.ceil((10 * 1000 - (now - last)) / 1000);
      await btn.reply({ content: `⏳ Catch your breath! Wait ${waitSec}s before training again.`, ephemeral: true }).catch(() => {});
      return;
    }
    lastClick.set(btn.user.id, now);
    trainingCounts[side]++;
    const teamName = side === 'A' ? teamA.name : teamB.name;
    await btn.reply({ content: `💪 Trained **${teamName}**! (${trainingCounts[side]} reps banked)`, ephemeral: true }).catch(() => {});
  });

  await new Promise((resolve) => collector.on('end', resolve));
  await halfTimeMsg.edit({ components: [] }).catch(() => {});

  return { trainingCounts, addedSeconds };
}

// ============================================================
// PRE-MATCH PREDICTION — one vote per person, changeable, 30s window
// ============================================================
async function runPrediction(channel, teamA, teamB) {
  const token = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`predict_A_${token}`).setLabel(`🔮 ${teamA.name}`).setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`predict_B_${token}`).setLabel(`🔮 ${teamB.name}`).setStyle(ButtonStyle.Success),
  );
  const predictMsg = await channel.send({
    embeds: [new EmbedBuilder().setTitle('🔮 Who wins this one?')
      .setDescription(`Cast your prediction below! One vote per person — click again anytime to change it.\n⏱️ Voting closes in 30 seconds.`)
      .setColor(0x9b59b6)],
    components: [row],
  });

  const votes = new Map(); // userId -> 'A' | 'B'
  const collector = predictMsg.createMessageComponentCollector({ componentType: ComponentType.Button, time: 30 * 1000 });
  collector.on('collect', async (btn) => {
    const side = btn.customId.startsWith('predict_A_') ? 'A' : 'B';
    votes.set(btn.user.id, side);
    const teamName = side === 'A' ? teamA.name : teamB.name;
    await btn.reply({ content: `✅ Locked in: **${teamName}** to win!`, ephemeral: true }).catch(() => {});
  });

  await new Promise((resolve) => collector.on('end', resolve));
  await predictMsg.edit({ components: [] }).catch(() => {});

  let votesA = 0, votesB = 0;
  for (const side of votes.values()) { if (side === 'A') votesA++; else votesB++; }
  const total = votesA + votesB;
  const pctA = total ? Math.round((votesA / total) * 100) : 0;
  const pctB = total ? Math.round((votesB / total) * 100) : 0;
  await channel.send({
    embeds: [new EmbedBuilder().setTitle('🔮 Prediction Results')
      .setDescription(total ? `**${teamA.name}**: ${votesA} votes (${pctA}%)\n**${teamB.name}**: ${votesB} votes (${pctB}%)` : 'No predictions cast — bold silence from the crowd!')
      .setColor(0x9b59b6)],
  });
}

async function playMatch(channel, teamAId, teamBId, roundLabel, options = {}) {
  const isCity = options.isCity || false;
  const teamA = isCity ? getCityTeam(teamAId) : getTeam(teamAId);
  const teamB = isCity ? getCityTeam(teamBId) : getTeam(teamBId);

  // This whole function used to have no outer safety net: unlike the
  // tournament "quick match" path, a single failed channel.send (a kickoff
  // embed, a half-time embed, a full-time embed — none of these were
  // wrapped) or an error inside a helper like runPrediction/
  // runHalfTimeTraining would throw straight out of here, abort the whole
  // interaction, and surface to the user as a bare "Something went wrong."
  // — exactly the symptom reported, including right after a normal-looking
  // Second Half kickoff with a couple of cards shown. Same fix as the
  // tournament path: contain it, log the real error, and settle the match
  // with a coin flip instead of losing it entirely.
  try {
    return await playMatchInner(channel, teamAId, teamBId, roundLabel, options, teamA, teamB);
  } catch (err) {
    console.error(`playMatch crashed for ${teamA?.name || teamAId} vs ${teamB?.name || teamBId}, falling back to a coin flip:`, err);
    const winnerId = Math.random() < 0.5 ? teamAId : teamBId;
    await channel.send({
      embeds: [new EmbedBuilder().setTitle(roundLabel || 'Match')
        .setDescription(`⚠️ That match hit a glitch mid-simulation, so it's being settled by a coin flip instead.\n**${(isCity ? getCityTeam(winnerId) : getTeam(winnerId))?.name || 'Winner'}** wins.`)
        .setColor(0xe67e22)],
    }).catch(() => {});
    const wA = isCity ? getCityTeam(teamAId) : getTeam(teamAId);
    const wB = isCity ? getCityTeam(teamBId) : getTeam(teamBId);
    if (wA?.wins !== undefined) (winnerId === teamAId ? wA.wins++ : wA.losses++);
    if (wB?.wins !== undefined) (winnerId === teamBId ? wB.wins++ : wB.losses++);
    if (!isCity) addCoins(winnerId, 25);
    saveData(data);
    matchCooldowns.set(channel.id, Date.now());
    return { goalsA: null, goalsB: null, penalties: null, winnerId };
  }
}

async function playMatchInner(channel, teamAId, teamBId, roundLabel, options, teamA, teamB) {
  const isCity = options.isCity || false;
  const squadA = isCity ? [] : getSquadPlayers(teamAId);
  const squadB = isCity ? [] : getSquadPlayers(teamBId);

  // ---- Cooldown: 30s minimum gap between matches in this channel ----
  const lastEnd = matchCooldowns.get(channel.id) || 0;
  const waitLeft = MATCH_COOLDOWN_MS - (Date.now() - lastEnd);
  if (waitLeft > 0) await delay(waitLeft);

  // ---- Pre-match prediction voting (one vote per person, changeable, 30s) ----
  await runPrediction(channel, teamA, teamB);

  const strengthA = teamStrength(teamA, squadA);
  const strengthB = teamStrength(teamB, squadB);

  let goalsA = applyBoostsToGoals(teamAId, baseGoalCount());
  let goalsB = applyBoostsToGoals(teamBId, baseGoalCount());
  goalsA = applyOpponentReduction(teamBId, goalsA); // teamB's ironWall reduces teamA's goals
  goalsB = applyOpponentReduction(teamAId, goalsB);
  goalsA = applyStrengthToGoals(goalsA, strengthA, strengthB);
  goalsB = applyStrengthToGoals(goalsB, strengthB, strengthA);
  [goalsA, goalsB] = applyDominanceGoals(teamA, teamB, goalsA, goalsB);

  const goalEventsA = generateGoalEvents(goalsA, squadA, teamA.name, 'A', squadB, teamB.name);
  const goalEventsB = generateGoalEvents(goalsB, squadB, teamB.name, 'B', squadA, teamA.name);
  const flavorEvents = generateFlavorEvents(squadA, squadB, teamA.name, teamB.name);
  const allEvents = [...goalEventsA, ...goalEventsB, ...flavorEvents].sort((a, b) => a.minute - b.minute);
  const firstHalfEvents = allEvents.filter((e) => e.minute <= 45);
  const secondHalfEvents = allEvents.filter((e) => e.minute > 45);

  const kickoffEmbed = new EmbedBuilder().setTitle(`⚽ ${roundLabel}: Kickoff!`).setDescription(`**${teamA.name}** vs **${teamB.name}**`).setColor(0x2ecc71);
  if (!isCity) kickoffEmbed.setThumbnail(getTeamThumbnail(teamA));
  await channel.send({ embeds: [kickoffEmbed] });

  let runningA = 0, runningB = 0;

  for (const ev of firstHalfEvents) {
    await delay(2500);
    if (ev.type === 'goal') { if (ev.side === 'A') runningA++; else runningB++; }
    const scoreLine = ev.type === 'goal' ? `**${teamA.name}** ${runningA} - ${runningB} **${teamB.name}**` : null;
    await sendEventLine(channel, ev, scoreLine);
  }

  // ---- Half-time: training window, then apply bonus goals to the second half ----
  const { trainingCounts, addedSeconds } = await runHalfTimeTraining(channel, teamA, teamB, runningA, runningB, teamAId, teamBId);

  const bonusA = computeTrainingBonusGoals(trainingCounts.A);
  const bonusB = computeTrainingBonusGoals(trainingCounts.B);
  if (bonusA > 0) {
    goalsA += bonusA;
    const bonusEvents = generateGoalEvents(bonusA, squadA, teamA.name, 'A', squadB, teamB.name)
      .map((e) => ({ ...e, minute: 46 + Math.floor(Math.random() * 44) }));
    goalEventsA.push(...bonusEvents);
    secondHalfEvents.push(...bonusEvents);
  }
  if (bonusB > 0) {
    goalsB += bonusB;
    const bonusEvents = generateGoalEvents(bonusB, squadB, teamB.name, 'B', squadA, teamA.name)
      .map((e) => ({ ...e, minute: 46 + Math.floor(Math.random() * 44) }));
    goalEventsB.push(...bonusEvents);
    secondHalfEvents.push(...bonusEvents);
  }
  secondHalfEvents.sort((a, b) => a.minute - b.minute);

  const kickoffLines = [`🟢 Second Half — Kickoff! (${addedSeconds}s added time played out at the break)`];
  if (bonusA > 0) kickoffLines.push(`🏋️ ${teamA.name}'s training paid off — **+${bonusA} bonus goal${bonusA > 1 ? 's' : ''}** coming their way!`);
  if (bonusB > 0) kickoffLines.push(`🏋️ ${teamB.name}'s training paid off — **+${bonusB} bonus goal${bonusB > 1 ? 's' : ''}** coming their way!`);
  if (bonusA === 0 && bonusB === 0) kickoffLines.push('No bonus goals earned from the training session — back to open play!');
  await channel.send({ embeds: [new EmbedBuilder().setTitle('🟢 Second Half').setDescription(kickoffLines.join('\n')).setColor(0x2ecc71)] });

  for (const ev of secondHalfEvents) {
    await delay(2500);
    if (ev.type === 'goal') { if (ev.side === 'A') runningA++; else runningB++; }
    const scoreLine = ev.type === 'goal' ? `**${teamA.name}** ${runningA} - ${runningB} **${teamB.name}**` : null;
    await sendEventLine(channel, ev, scoreLine);
  }
  await delay(1500);

  // ---- Extra Time: only if still level after 90+ ----
  if (goalsA === goalsB) {
    await channel.send({
      embeds: [new EmbedBuilder().setTitle('⏱️ Full-Time — Still Level!')
        .setDescription(`**${teamA.name}** ${runningA} - ${runningB} **${teamB.name}**\n\nHeading to Extra Time — two 15-minute halves!`)
        .setColor(0xe67e22)],
    });
    await delay(30000);

    // ET First Half: 91'-105'
    await channel.send({ embeds: [new EmbedBuilder().setTitle("🟠 Extra Time — First Half Kickoff! (91')").setColor(0xe67e22)] });
    const et1Events = [
      ...generateExtraTimeGoalEvents(extraTimeGoalCount(), squadA, teamA.name, 'A', squadB, teamB.name, 91, 105),
      ...generateExtraTimeGoalEvents(extraTimeGoalCount(), squadB, teamB.name, 'B', squadA, teamA.name, 91, 105),
    ].sort((a, b) => a.minute - b.minute);
    for (const ev of et1Events) {
      await delay(2500);
      if (ev.type === 'goal') {
        if (ev.side === 'A') { runningA++; goalsA++; goalEventsA.push(ev); } else { runningB++; goalsB++; goalEventsB.push(ev); }
      }
      const scoreLine = ev.type === 'goal' ? `**${teamA.name}** ${runningA} - ${runningB} **${teamB.name}**` : null;
      await sendEventLine(channel, ev, scoreLine);
    }

    // ET Half-Time
    await channel.send({
      embeds: [new EmbedBuilder().setTitle('🟡 Half-Time (Extra Time)')
        .setDescription(`**${teamA.name}** ${runningA} - ${runningB} **${teamB.name}**\n\nShort break — second period of extra time coming up!`)
        .setColor(0xf1c40f)],
    });
    await delay(30000);

    // ET Second Half: 106'-120'
    await channel.send({ embeds: [new EmbedBuilder().setTitle("🟠 Extra Time — Second Half Kickoff! (106')").setColor(0xe67e22)] });
    const et2Events = [
      ...generateExtraTimeGoalEvents(extraTimeGoalCount(), squadA, teamA.name, 'A', squadB, teamB.name, 106, 120),
      ...generateExtraTimeGoalEvents(extraTimeGoalCount(), squadB, teamB.name, 'B', squadA, teamA.name, 106, 120),
    ].sort((a, b) => a.minute - b.minute);
    for (const ev of et2Events) {
      await delay(2500);
      if (ev.type === 'goal') {
        if (ev.side === 'A') { runningA++; goalsA++; goalEventsA.push(ev); } else { runningB++; goalsB++; goalEventsB.push(ev); }
      }
      const scoreLine = ev.type === 'goal' ? `**${teamA.name}** ${runningA} - ${runningB} **${teamB.name}**` : null;
      await sendEventLine(channel, ev, scoreLine);
    }
    await delay(1500);
    await channel.send({
      embeds: [new EmbedBuilder().setTitle('🏁 End of Extra Time (120\')')
        .setDescription(`**${teamA.name}** ${runningA} - ${runningB} **${teamB.name}**`)
        .setColor(0xe67e22)],
    });
  }

  let rankDemotion;
  [goalsA, goalsB, rankDemotion] = applyEndgameGoals(teamA, teamB, goalsA, goalsB);

  let penalties = null;
  let winnerId;
  if (goalsA === goalsB) {
    let penA = 0, penB = 0;
    for (let i = 0; i < 5; i++) { if (Math.random() < 0.75) penA++; if (Math.random() < 0.75) penB++; }
    while (penA === penB) { if (Math.random() < 0.5) penA++; else penB++; }
    penalties = { penA, penB };
    winnerId = applyEndgamePenaltyWinner(teamA, teamB, teamAId, teamBId, penA > penB ? teamAId : teamBId);
  } else {
    winnerId = goalsA > goalsB ? teamAId : teamBId;
  }

  const resultEmbed = new EmbedBuilder()
    .setTitle(roundLabel)
    .setDescription(
      `**${teamA.name}**  ${goalsA} - ${goalsB}  **${teamB.name}**\n` +
      `🏁 Full-Time${penalties ? ` (pens: ${penalties.penA}-${penalties.penB})` : ''} • <t:${Math.floor(Date.now() / 1000)}:d>`
    )
    .addFields(
      { name: `${teamA.name} Scorers`, value: formatScorerList(goalEventsA), inline: true },
      { name: `${teamB.name} Scorers`, value: formatScorerList(goalEventsB), inline: true },
    )
    .setColor(0x2ecc71);
  if (!isCity) { resultEmbed.setAuthor({ name: teamA.name, iconURL: getTeamThumbnail(teamA) }); resultEmbed.setThumbnail(getTeamThumbnail(teamB)); }
  await channel.send({ embeds: [resultEmbed] });
  const rankNote = rankChangeAnnouncement(rankDemotion);
  if (rankNote) await channel.send({ embeds: [new EmbedBuilder().setDescription(rankNote).setColor(0x9b59b6)] }).catch(() => {});

  const loserId = winnerId === teamAId ? teamBId : teamAId;
  recordMatchResult(teamA, teamB, teamAId, teamBId, winnerId, penalties);
  recordMatchAwardStats(teamAId, teamBId, goalEventsA, goalEventsB, goalsA, goalsB, winnerId);
  if (!isCity) addCoins(winnerId, 25); // city/league games are for fun only — no coin reward
  saveData(data);
  matchCooldowns.set(channel.id, Date.now());

  return { goalsA, goalsB, penalties, winnerId };
}

// ============================================================
// QUICK (highlights-only) MATCH — used for tournament knockout matches so
// a whole bracket doesn't take forever to play through. No prediction
// vote, no half-time training window, no per-event animated delays —
// just one "highlights" embed with the final score and the goals, then
// straight on to the next match.
// ============================================================
// Knockout ties: the vast majority are settled in extra time (a decisive
// goal, favouring the stronger side) so penalties are the rare exception,
// not what every tournament match comes down to.
const EXTRA_TIME_DECIDES_CHANCE = 0.92;
function breakKnockoutTie(teamA, teamB, teamAId, teamBId, goalsA, goalsB, strengthA, strengthB) {
  if (goalsA !== goalsB || Math.random() > EXTRA_TIME_DECIDES_CHANCE) return { goalsA, goalsB, etSide: null };
  const pA = Math.min(0.75, Math.max(0.25, 0.5 + (strengthA - strengthB) / 200));
  const dflt = Math.random() < pA ? teamAId : teamBId;
  // Rank protections still decide who gets the decisive extra-time goal.
  const winnerId = applyEndgamePenaltyWinner(teamA, teamB, teamAId, teamBId, dflt);
  const etSide = winnerId === teamAId ? 'A' : 'B';
  return { goalsA: goalsA + (etSide === 'A' ? 1 : 0), goalsB: goalsB + (etSide === 'B' ? 1 : 0), etSide };
}

async function playMatchQuick(channel, teamAId, teamBId, roundLabel) {
  const teamA = getTeam(teamAId);
  const teamB = getTeam(teamBId);

  // A whole knockout bracket chains dozens of these calls back to back
  // (startNextKnockoutMatch calls itself after every match). If any one
  // match throws for ANY reason, that used to propagate all the way up and
  // abort the entire rest of the bracket with a generic "Something went
  // wrong" — the exact symptom reported. Instead: log the real error (so
  // it can actually be diagnosed) and fall back to a coin-flip result so
  // the tournament always keeps moving.
  try {
    const squadA = getSquadPlayers(teamAId);
    const squadB = getSquadPlayers(teamBId);
    const strengthA = teamStrength(teamA, squadA);
    const strengthB = teamStrength(teamB, squadB);

    let goalsA = applyBoostsToGoals(teamAId, baseGoalCount());
    let goalsB = applyBoostsToGoals(teamBId, baseGoalCount());
    goalsA = applyOpponentReduction(teamBId, goalsA);
    goalsB = applyOpponentReduction(teamAId, goalsB);
    goalsA = applyStrengthToGoals(goalsA, strengthA, strengthB);
    goalsB = applyStrengthToGoals(goalsB, strengthB, strengthA);
    [goalsA, goalsB] = applyDominanceGoals(teamA, teamB, goalsA, goalsB);
    let rankDemotion;
    [goalsA, goalsB, rankDemotion] = applyEndgameGoals(teamA, teamB, goalsA, goalsB);
    let etSide;
    ({ goalsA, goalsB, etSide } = breakKnockoutTie(teamA, teamB, teamAId, teamBId, goalsA, goalsB, strengthA, strengthB));

    const goalEventsA = generateGoalEvents(goalsA, squadA, teamA.name, 'A', squadB, teamB.name);
    const goalEventsB = generateGoalEvents(goalsB, squadB, teamB.name, 'B', squadA, teamA.name);
    // If extra time settled it (and the result stood), move that side's last goal into ET.
    const decidedInET = !!etSide && goalsA !== goalsB && (etSide === 'A' ? goalsA > goalsB : goalsB > goalsA);
    if (decidedInET) {
      const evs = (etSide === 'A' ? goalEventsA : goalEventsB).filter((e) => e.type === 'goal');
      const last = evs[evs.length - 1];
      if (last) { last.minute = 91 + Math.floor(Math.random() * 29); last.et = true; }
    }
    for (const ev of goalEventsA) if (ev.type === 'goal') recordGoal(ev.player);
    for (const ev of goalEventsB) if (ev.type === 'goal') recordGoal(ev.player);

    let penalties = null;
    let winnerId;
    if (goalsA === goalsB) {
      let penA = 0, penB = 0;
      for (let i = 0; i < 5; i++) { if (Math.random() < 0.75) penA++; if (Math.random() < 0.75) penB++; }
      while (penA === penB) { if (Math.random() < 0.5) penA++; else penB++; }
      penalties = { penA, penB };
      winnerId = applyEndgamePenaltyWinner(teamA, teamB, teamAId, teamBId, penA > penB ? teamAId : teamBId);
    } else {
      winnerId = goalsA > goalsB ? teamAId : teamBId;
    }

    const highlights = [...goalEventsA, ...goalEventsB]
      .filter((e) => e.type === 'goal')
      .sort((a, b) => a.minute - b.minute)
      .map((e) => `⚽ ${e.et ? `${e.minute}'` : formatMinute(e.minute)} — ${e.player}${e.isPenalty ? ' (pen)' : ''}${e.et ? ' (ET)' : ''} (${e.side === 'A' ? teamA.name : teamB.name})`);

    const resultEmbed = new EmbedBuilder()
      .setTitle(roundLabel)
      .setDescription(
        `**${teamA.name}**  ${goalsA} - ${goalsB}  **${teamB.name}**\n` +
        `🏁 ${penalties ? `Full-Time (pens: ${penalties.penA}-${penalties.penB})` : decidedInET ? 'Full-Time (a.e.t.)' : 'Full-Time'}` +
        (highlights.length ? `\n\n**Highlights:**\n${highlights.join('\n')}` : '\n\nA quiet one — no goals.')
      )
      .setColor(0x2ecc71)
      .setAuthor({ name: teamA.name, iconURL: getTeamThumbnail(teamA) })
      .setThumbnail(getTeamThumbnail(teamB));
    await channel.send({ embeds: [resultEmbed] }).catch((err) => console.error('playMatchQuick send failed:', err));
    const rankNote = rankChangeAnnouncement(rankDemotion);
    if (rankNote) await channel.send({ embeds: [new EmbedBuilder().setDescription(rankNote).setColor(0x9b59b6)] }).catch(() => {});

    recordMatchResult(teamA, teamB, teamAId, teamBId, winnerId, penalties);
    recordMatchAwardStats(teamAId, teamBId, goalEventsA, goalEventsB, goalsA, goalsB, winnerId);
    addCoins(winnerId, 25);
    saveData(data);

    return { goalsA, goalsB, penalties, winnerId };
  } catch (err) {
    console.error(`playMatchQuick crashed for ${teamA?.name || teamAId} vs ${teamB?.name || teamBId}, falling back to a coin flip:`, err);
    const winnerId = Math.random() < 0.5 ? teamAId : teamBId;
    await channel.send({
      embeds: [new EmbedBuilder().setTitle(roundLabel)
        .setDescription(`⚠️ That match hit a glitch mid-simulation, so it's being settled by a coin flip instead.\n**${getTeam(winnerId)?.name || 'Winner'}** goes through.`)
        .setColor(0xe67e22)],
    }).catch(() => {});
    if (teamA?.wins !== undefined) (winnerId === teamAId ? teamA.wins++ : teamA.losses++);
    if (teamB?.wins !== undefined) (winnerId === teamBId ? teamB.wins++ : teamB.losses++);
    addCoins(winnerId, 25);
    saveData(data);
    return { goalsA: null, goalsB: null, penalties: null, winnerId };
  }
}

// ============================================================
// INSTANT (unanimated) MATCH — used for group-stage fixtures, so a
// full group phase doesn't take forever to play through
// ============================================================
function simulateMatchInstant(teamAId, teamBId) {
  const teamA = getTeam(teamAId);
  const teamB = getTeam(teamBId);
  const strengthA = teamStrength(teamA, getSquadPlayers(teamAId));
  const strengthB = teamStrength(teamB, getSquadPlayers(teamBId));
  let goalsA = applyBoostsToGoals(teamAId, baseGoalCount());
  let goalsB = applyBoostsToGoals(teamBId, baseGoalCount());
  goalsA = applyOpponentReduction(teamBId, goalsA);
  goalsB = applyOpponentReduction(teamAId, goalsB);
  goalsA = applyStrengthToGoals(goalsA, strengthA, strengthB);
  goalsB = applyStrengthToGoals(goalsB, strengthB, strengthA);
  [goalsA, goalsB] = applyDominanceGoals(teamA, teamB, goalsA, goalsB);
  [goalsA, goalsB] = applyEndgameGoals(teamA, teamB, goalsA, goalsB);
  return { goalsA, goalsB };
}

// ============================================================
// TOURNAMENT — group stage (optional) + knockout bracket
// ============================================================
function roundNameForSize(size) {
  if (size >= 32) return 'Round of 32';
  if (size === 16) return 'Round of 16';
  if (size === 8) return 'Quarterfinals';
  if (size === 4) return 'Semifinals';
  if (size === 2) return 'Final';
  return `Round of ${size}`;
}
function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [copy[i], copy[j]] = [copy[j], copy[i]]; }
  return copy;
}
// The first round is drawn at random; every later round keeps bracket order
// (winner of match 1 plays winner of match 2, and so on) so the bracket tree
// stays consistent instead of re-shuffling the survivors each round.
function buildKnockoutRound(participants, keepOrder = false) {
  const shuffled = keepOrder ? [...participants] : shuffle(participants);
  const matches = [];
  for (let i = 0; i < shuffled.length; i += 2) matches.push({ p1: shuffled[i], p2: shuffled[i + 1], winner: null, result: null });
  return matches;
}
function tournamentDisplayName(t) {
  if (t.type === 'worldcup') return `FIFA World Cup ${new Date().getFullYear()}™`;
  if (t.type === 'championsleague') return 'UEFA Champions League';
  if (t.type === 'europaleague') return 'UEFA Europa League';
  if (t.type === 'copaamerica') return 'Copa América';
  if (t.type === 'euros') return 'UEFA European Championship';
  if (t.type === 'afcon') return 'Africa Cup of Nations';
  return t.name;
}
async function getTournamentChannel(guild) {
  const t = getTournament(guild.id);
  if (!t?.channelId) return null;
  return guild.channels.cache.get(t.channelId) || await guild.channels.fetch(t.channelId).catch(() => null);
}

function buildRoundRobin(group) {
  const matches = [];
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) matches.push({ p1: group[i], p2: group[j], played: false, goalsA: null, goalsB: null });
  }
  return matches;
}
function groupStandings(group, matches) {
  const table = {};
  for (const id of group) table[id] = { id, pts: 0, gf: 0, ga: 0, played: 0 };
  for (const m of matches) {
    if (!m.played) continue;
    table[m.p1].played++; table[m.p2].played++;
    table[m.p1].gf += m.goalsA; table[m.p1].ga += m.goalsB;
    table[m.p2].gf += m.goalsB; table[m.p2].ga += m.goalsA;
    if (m.goalsA > m.goalsB) table[m.p1].pts += 3;
    else if (m.goalsA < m.goalsB) table[m.p2].pts += 3;
    else { table[m.p1].pts += 1; table[m.p2].pts += 1; }
  }
  return Object.values(table).sort((a, b) => (b.pts - a.pts) || ((b.gf - b.ga) - (a.gf - a.ga)) || (b.gf - a.gf));
}

const TOURNAMENT_MATCH_GAP_MS = 10 * 1000;
// ============================================================
// BRACKET IMAGE — draws the classic two-sided tournament bracket
// (half the field on each side, converging on the final in the middle),
// with teams filled in as they advance. Needs @napi-rs/canvas; if it
// isn't installed the bot falls back to the text bracket.
// ============================================================
let canvasLib = null;
try {
  canvasLib = require('@napi-rs/canvas');
  for (const f of ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf']) {
    try { if (fs.existsSync(f)) { canvasLib.GlobalFonts.registerFromPath(f, 'BracketFont'); break; } } catch {}
  }
} catch { canvasLib = null; }

function bracketLayout(t) {
  const first = t.rounds?.[0];
  if (!first || first.length < 2) return null; // need at least semifinals
  const N = first.length * 2;
  const R = Math.log2(N); // levels 0..R-1
  if (!Number.isInteger(R)) return null;
  // box contents per level: level 0 = round-0 entrants, level l+1 = winners of round l
  const levels = [];
  levels.push(first.flatMap((m) => [m.p1, m.p2]));
  for (let l = 0; l < R - 1; l++) {
    const count = N >> (l + 1);
    const round = t.rounds[l];
    levels.push(Array.from({ length: count }, (_, i) => round?.[i]?.winner || null));
  }
  return { N, R, levels };
}

function renderBracketPng(t) {
  if (!canvasLib) return null;
  const lay = bracketLayout(t);
  if (!lay) return null;
  const { N, R, levels } = lay;
  const bw = 170, bh = 26, step = 190, margin = 24, centerGap = 150, topPad = 90;
  const perSide0 = N / 2;
  const slot = 36;
  const W = 2 * (margin + (R - 1) * step + bw) + centerGap;
  const H = Math.max(topPad + perSide0 * slot + 50, 420);
  const canvas = canvasLib.createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const FONT = canvasLib.GlobalFonts?.has?.('BracketFont') ? 'BracketFont' : 'sans-serif';
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);

  // y center of box j (index within its side) at level l
  const yc = (l, j) => topPad + (j + 0.5) * slot * Math.pow(2, l) ;
  const xLeft = (l) => margin + l * step;                 // left edge of a left-side box
  const xRight = (l) => W - margin - bw - l * step;       // left edge of a right-side box
  const nameOf = (id) => (id ? plainTeamName(getTeam(id)) : '');
  const fit = (text, max) => { let s = text; while (s.length > 3 && ctx.measureText(s).width > max) s = s.slice(0, -2); return s === text ? s : s.trimEnd() + '…'; };

  ctx.fillStyle = '#111'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = `bold 30px ${FONT}`;
  ctx.fillText(fit(tournamentDisplayName(t).replace(/™/g, ''), W - 80), W / 2, 34);
  ctx.font = `16px ${FONT}`; ctx.fillStyle = '#555';
  ctx.fillText(`${roundNameForSize(N)} → Final`, W / 2, 62);

  const boxes = []; // remember positions for connectors
  for (let l = 0; l < R; l++) {
    const count = levels[l].length;
    const half = count / 2;
    boxes[l] = [];
    for (let i = 0; i < count; i++) {
      const left = i < half;
      const j = left ? i : i - half;
      const x = left ? xLeft(l) : xRight(l);
      const y = yc(l, j);
      boxes[l][i] = { x, y, left };
      const id = levels[l][i];
      const advanced = id && t.rounds[l]?.[Math.floor(i / 2)]?.winner === id;
      const eliminated = id && t.rounds[l]?.[Math.floor(i / 2)]?.winner && !advanced;
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#111';
      ctx.fillStyle = advanced ? '#d5f5dc' : '#ffffff';
      ctx.fillRect(x, y - bh / 2, bw, bh); ctx.strokeRect(x, y - bh / 2, bw, bh);
      if (id) {
        ctx.fillStyle = eliminated ? '#999' : '#111';
        ctx.font = `${advanced ? 'bold ' : ''}14px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.fillText(fit(nameOf(id), bw - 12), x + bw / 2, y + 1);
      }
    }
  }
  // connectors: box (l,i) -> parent (l+1, floor(i/2)) elbows
  ctx.strokeStyle = '#111'; ctx.lineWidth = 1.5;
  for (let l = 0; l < R - 1; l++) {
    levels[l].forEach((_, i) => {
      const b = boxes[l][i];
      const p = boxes[l + 1][Math.floor(i / 2)];
      const x1 = b.left ? b.x + bw : b.x;
      const x2 = b.left ? p.x : p.x + bw;
      const mid = (x1 + x2) / 2;
      ctx.beginPath(); ctx.moveTo(x1, b.y); ctx.lineTo(mid, b.y); ctx.lineTo(mid, p.y); ctx.lineTo(x2, p.y); ctx.stroke();
    });
  }
  // final: line between the two finalists, champion on top
  const fl = boxes[R - 1][0], fr = boxes[R - 1][1];
  ctx.beginPath(); ctx.moveTo(fl.x + bw, fl.y); ctx.lineTo(fr.x, fr.y); ctx.stroke();
  const champId = t.champion || t.rounds[R - 1]?.[0]?.winner || null;
  ctx.textAlign = 'center';
  const cx = W / 2, cy = fl.y - 46;
  ctx.font = `bold 20px ${FONT}`; ctx.fillStyle = '#b8860b';
  ctx.fillText(champId ? `CHAMPION` : 'FINAL', cx, cy);
  if (champId) { ctx.font = `bold 18px ${FONT}`; ctx.fillStyle = '#111'; ctx.fillText(fit(nameOf(champId), centerGap + 40), cx, cy + 24); }
  // third-place playoff, tucked under the final
  const sf = t.rounds[R - 2];
  let tp = t.thirdPlace;
  if (!tp && sf && sf.length === 2 && sf.every((m) => m.winner)) {
    const ls = sf.map((m) => (m.winner === m.p1 ? m.p2 : m.p1));
    tp = { p1: ls[0], p2: ls[1], winner: null };
  }
  const ty = Math.max(fl.y + 90, H - 120);
  ctx.textAlign = 'center'; ctx.font = `bold 16px ${FONT}`; ctx.fillStyle = '#8c5a2b';
  ctx.fillText('3RD PLACE', cx, ty - 22);
  [tp?.p1, tp?.p2].forEach((id, k) => {
    const y = ty + k * 32;
    const won = id && tp?.winner === id;
    const lost = id && tp?.winner && !won;
    ctx.lineWidth = 1.5; ctx.strokeStyle = '#111';
    ctx.fillStyle = won ? '#f3dcc0' : '#ffffff';
    ctx.fillRect(cx - bw / 2, y - bh / 2, bw, bh); ctx.strokeRect(cx - bw / 2, y - bh / 2, bw, bh);
    if (id) { ctx.fillStyle = lost ? '#999' : '#111'; ctx.font = `${won ? 'bold ' : ''}14px ${FONT}`; ctx.fillText(fit(nameOf(id), bw - 12), cx, y + 1); }
  });
  return canvas.toBuffer('image/png');
}

// Sends the bracket as an image (plus the round's match list as text).
async function sendBracketImage(channel, t, extra = {}) {
  let png = null;
  try { png = renderBracketPng(t); } catch (err) { console.error('bracket render failed (falling back to text):', err); }
  if (!png) return false;
  try {
    const file = new AttachmentBuilder(png, { name: 'bracket.png' });
    const embed = new EmbedBuilder().setTitle(extra.title || `🏆 ${tournamentDisplayName(t)} — Bracket`).setImage('attachment://bracket.png').setColor(0x3498db);
    if (extra.description) embed.setDescription(extra.description);
    if (extra.footer) embed.setFooter({ text: extra.footer });
    await channel.send({ embeds: [embed], files: [file] });
    return true;
  } catch (err) { console.error('bracket image send failed:', err); return false; }
}

async function startNextKnockoutMatch(guild) {
  const t = getTournament(guild.id);
  if (!t || t.status !== 'knockout' || t.knockoutPending) return;
  const round = t.rounds[t.rounds.length - 1];
  const idx = round.findIndex((m) => !m.winner);

  if (idx === -1) {
    const winners = round.map((m) => m.winner);

    // Semifinals just finished (2 matches, 4 teams) — play the third-place
    // playoff between the two losers before moving on to the Final.
    if (round.length === 2 && !t.thirdPlacePlayed) {
      t.thirdPlacePlayed = true;
      const losers = round.map((m) => (m.winner === m.p1 ? m.p2 : m.p1));
      t.thirdPlace = { p1: losers[0], p2: losers[1], winner: null };
      saveData(data);
      const channel = await getTournamentChannel(guild);
      if (channel) {
        await channel.send({ embeds: [new EmbedBuilder().setTitle('🥉 Third Place Playoff').setColor(0xcd7f32)] });
        const thirdResult = await playMatchQuick(channel, losers[0], losers[1], 'Third Place Playoff');
        t.thirdPlace.winner = thirdResult.winnerId;
        saveData(data);
        addCoins(thirdResult.winnerId, 5000000);
        await channel.send({ embeds: [new EmbedBuilder().setTitle(`🥉 ${getTeam(thirdResult.winnerId).name} takes third place!`).setDescription('+5,000,000 coins').setColor(0xcd7f32)] });
        await delay(TOURNAMENT_MATCH_GAP_MS);
      }
    }

    if (winners.length === 1) { await crownChampion(guild, winners[0]); return; }
    t.rounds.push(buildKnockoutRound(winners, true));
    saveData(data);
    const channel = await getTournamentChannel(guild);
    if (channel) await channel.send({ embeds: [new EmbedBuilder().setTitle(`🏆 ${tournamentDisplayName(t)} — ${roundNameForSize(winners.length)} begins!`).setColor(0x3498db)] });
    if (channel) await sendBracketImage(channel, t, { title: `🏆 ${tournamentDisplayName(t)} — ${roundNameForSize(winners.length)} bracket` });
    return startNextKnockoutMatch(guild);
  }

  const match = round[idx];
  const channel = await getTournamentChannel(guild);
  if (!channel) return;
  const result = await playMatchQuick(channel, match.p1, match.p2, roundNameForSize(round.length * 2));
  match.winner = result.winnerId;
  match.result = result;
  saveData(data);
  await delay(TOURNAMENT_MATCH_GAP_MS); // cooldown between matches so the channel doesn't flood
  await startNextKnockoutMatch(guild);
}

async function crownChampion(guild, championId) {
  const t = getTournament(guild.id);
  t.status = 'completed';
  t.champion = championId;
  const champTeam = getTeam(championId);
  champTeam.trophies += 1;
  const CHAMPION_PRIZE_COINS = 53000000;
  addCoins(championId, CHAMPION_PRIZE_COINS);
  saveData(data);

  // The prize role is an ultra-rare 1-in-1000 bonus, not guaranteed
  let wonRole = false;
  if (t.prizeRoleId && Math.random() < 1 / 1000) {
    wonRole = true;
    const member = await guild.members.fetch(championId).catch(() => null);
    if (member) await member.roles.add(t.prizeRoleId).catch(() => {});
  }

  const channel = await getTournamentChannel(guild);
  if (channel) {
    const desc = `Prize: ${t.prize}\n+${CHAMPION_PRIZE_COINS.toLocaleString()} coins awarded.` +
      (t.prizeRoleId ? (wonRole ? '\n🎉 INCREDIBLE — also won the ultra-rare (1/1000) tournament role!' : '\n(Missed the 1/1000 chance at the bonus tournament role — so close!)') : '');
    await channel.send({
      embeds: [new EmbedBuilder().setTitle(`🏆🎉 ${champTeam.name} WINS ${tournamentDisplayName(t)}!`)
        .setDescription(desc).setThumbnail(getTeamThumbnail(champTeam)).setColor(0xffd700)],
    });
  }
  if (channel && t.rounds?.length) await sendBracketImage(channel, t, { title: `🏆 ${tournamentDisplayName(t)} — Final bracket` });

  // Clean up any AI teams now that the tournament is over (after the
  // result embed above, so the champion's name/flag still had a team
  // record to read from when it was built).
  if (t.aiIds?.length) { for (const aiId of t.aiIds) despawnAIOpponent(aiId); saveData(data); }
}

// ============================================================
// SLASH COMMANDS
// ============================================================
// ============================================================
// AWARDS — real Ballon d'Or history + the bot's own yearly individual
// awards (Ballon d'Or, Golden Boot, Playmaker, Golden Glove, ...), worked
// out from the goals/assists/clean sheets/man-of-the-match stats players
// pile up in every match (quick tournament games and full sims alike).
// ============================================================
const REAL_BALLON_DOR = [
  [1956, 'Stanley Matthews', 'Blackpool'], [1957, 'Alfredo Di Stéfano', 'Real Madrid'], [1958, 'Raymond Kopa', 'Real Madrid'],
  [1959, 'Alfredo Di Stéfano', 'Real Madrid'], [1960, 'Luis Suárez', 'Barcelona'], [1961, 'Omar Sívori', 'Juventus'],
  [1962, 'Josef Masopust', 'Dukla Prague'], [1963, 'Lev Yashin', 'Dynamo Moscow'], [1964, 'Denis Law', 'Manchester United'],
  [1965, 'Eusébio', 'Benfica'], [1966, 'Bobby Charlton', 'Manchester United'], [1967, 'Flórián Albert', 'Ferencváros'],
  [1968, 'George Best', 'Manchester United'], [1969, 'Gianni Rivera', 'AC Milan'], [1970, 'Gerd Müller', 'Bayern Munich'],
  [1971, 'Johan Cruyff', 'Ajax'], [1972, 'Franz Beckenbauer', 'Bayern Munich'], [1973, 'Johan Cruyff', 'Barcelona'],
  [1974, 'Johan Cruyff', 'Barcelona'], [1975, 'Oleg Blokhin', 'Dynamo Kyiv'], [1976, 'Franz Beckenbauer', 'Bayern Munich'],
  [1977, 'Allan Simonsen', 'Borussia Mönchengladbach'], [1978, 'Kevin Keegan', 'Hamburg'], [1979, 'Kevin Keegan', 'Hamburg'],
  [1980, 'Karl-Heinz Rummenigge', 'Bayern Munich'], [1981, 'Karl-Heinz Rummenigge', 'Bayern Munich'], [1982, 'Paolo Rossi', 'Juventus'],
  [1983, 'Michel Platini', 'Juventus'], [1984, 'Michel Platini', 'Juventus'], [1985, 'Michel Platini', 'Juventus'],
  [1986, 'Igor Belanov', 'Dynamo Kyiv'], [1987, 'Ruud Gullit', 'AC Milan'], [1988, 'Marco van Basten', 'AC Milan'],
  [1989, 'Marco van Basten', 'AC Milan'], [1990, 'Lothar Matthäus', 'Inter Milan'], [1991, 'Jean-Pierre Papin', 'Marseille'],
  [1992, 'Marco van Basten', 'AC Milan'], [1993, 'Roberto Baggio', 'Juventus'], [1994, 'Hristo Stoichkov', 'Barcelona'],
  [1995, 'George Weah', 'AC Milan'], [1996, 'Matthias Sammer', 'Borussia Dortmund'], [1997, 'Ronaldo', 'Inter Milan'],
  [1998, 'Zinedine Zidane', 'Juventus'], [1999, 'Rivaldo', 'Barcelona'], [2000, 'Luís Figo', 'Real Madrid'],
  [2001, 'Michael Owen', 'Liverpool'], [2002, 'Ronaldo', 'Real Madrid'], [2003, 'Pavel Nedvěd', 'Juventus'],
  [2004, 'Andriy Shevchenko', 'AC Milan'], [2005, 'Ronaldinho', 'Barcelona'], [2006, 'Fabio Cannavaro', 'Real Madrid'],
  [2007, 'Kaká', 'AC Milan'], [2008, 'Cristiano Ronaldo', 'Manchester United'], [2009, 'Lionel Messi', 'Barcelona'],
  [2010, 'Lionel Messi', 'Barcelona'], [2011, 'Lionel Messi', 'Barcelona'], [2012, 'Lionel Messi', 'Barcelona'],
  [2013, 'Cristiano Ronaldo', 'Real Madrid'], [2014, 'Cristiano Ronaldo', 'Real Madrid'], [2015, 'Lionel Messi', 'Barcelona'],
  [2016, 'Cristiano Ronaldo', 'Real Madrid'], [2017, 'Cristiano Ronaldo', 'Real Madrid'], [2018, 'Luka Modrić', 'Real Madrid'],
  [2019, 'Lionel Messi', 'Barcelona'], [2020, null, null], [2021, 'Lionel Messi', 'Paris Saint-Germain'],
  [2022, 'Karim Benzema', 'Real Madrid'], [2023, 'Lionel Messi', 'Inter Miami'], [2024, 'Rodri', 'Manchester City'],
  [2025, 'Ousmane Dembélé', 'Paris Saint-Germain'],
];

function newAwardsState() {
  return { season: new Date().getFullYear(), stats: { goals: {}, assists: {}, cleanSheets: {}, motm: {} }, meta: {}, teamWins: {}, goalLog: [], veterans: {}, history: {} };
}
function ensureAwards() {
  data.awards ??= newAwardsState();
  const a = data.awards;
  a.stats ??= { goals: {}, assists: {}, cleanSheets: {}, motm: {} };
  for (const k of ['goals', 'assists', 'cleanSheets', 'motm']) a.stats[k] ??= {};
  a.meta ??= {}; a.teamWins ??= {}; a.goalLog ??= []; a.veterans ??= {}; a.history ??= {};
  a.season ??= new Date().getFullYear();
  return a;
}
function bump(obj, key, n = 1) { obj[key] = (obj[key] || 0) + n; }

// Called once per finished match with the squads and goal events.
function recordMatchAwardStats(teamAId, teamBId, goalEventsA, goalEventsB, goalsA, goalsB, winnerId) {
  try {
    const a = ensureAwards();
    rolloverSeasonIfNeeded();
    const teamA = getTeam(teamAId), teamB = getTeam(teamBId);
    const sides = [
      { id: teamAId, team: teamA, opp: teamB, squad: getSquadPlayers(teamAId), events: goalEventsA, scored: goalsA, conceded: goalsB },
      { id: teamBId, team: teamB, opp: teamA, squad: getSquadPlayers(teamBId), events: goalEventsB, scored: goalsB, conceded: goalsA },
    ];
    for (const s of sides) {
      for (const p of s.squad) a.meta[p.name] = { team: s.team?.name || '?', pos: p.position };
      const scorers = {};
      for (const ev of (s.events || [])) {
        if (ev.type !== 'goal') continue;
        bump(a.stats.goals, ev.player); bump(scorers, ev.player);
        // An assist for most non-penalty goals, from a different outfield teammate
        if (!ev.isPenalty && Math.random() < 0.75) {
          const mates = s.squad.filter((p) => p.position !== 'GK' && p.name !== ev.player);
          if (mates.length) bump(a.stats.assists, mates[Math.floor(Math.random() * mates.length)].name);
        }
        const entry = { player: ev.player, team: s.team?.name || '?', opp: s.opp?.name || '?', minute: ev.minute, season: a.season };
        if (a.goalLog.length < 150) a.goalLog.push(entry); else a.goalLog[Math.floor(Math.random() * 150)] = entry;
      }
      if (s.conceded === 0 && s.squad.length) {
        const gk = s.squad.find((p) => p.position === 'GK');
        if (gk) bump(a.stats.cleanSheets, gk.name);
        s.squad.filter((p) => p.position === 'DEF').sort((x, y) => (y.rating || 0) - (x.rating || 0)).slice(0, 4).forEach((p) => bump(a.stats.cleanSheets, p.name));
      }
      if (s.id === winnerId && s.squad.length) {
        // Man of the match: top scorer of the winners, else the GK on a clean sheet, else their best player
        const top = Object.entries(scorers).sort((x, y) => y[1] - x[1])[0];
        let motm = top?.[0];
        if (!motm && s.conceded === 0) motm = s.squad.find((p) => p.position === 'GK')?.name;
        if (!motm) motm = [...s.squad].sort((x, y) => (y.rating || 0) - (x.rating || 0))[0]?.name;
        if (motm) bump(a.stats.motm, motm);
      }
      if (s.id === winnerId && !String(s.id).startsWith('ai-')) bump(a.teamWins, s.id);
    }
  } catch (err) { console.error('recordMatchAwardStats failed (ignored):', err); }
}

function ballonScore(name) {
  const st = ensureAwards().stats;
  const pos = ensureAwards().meta[name]?.pos;
  return (st.goals[name] || 0) * 3 + (st.assists[name] || 0) * 2 + (st.motm[name] || 0) * 3 + ((pos === 'GK' || pos === 'DEF') ? (st.cleanSheets[name] || 0) * 1.5 : 0);
}
function topOf(counts, filter) {
  const rows = Object.entries(counts).filter(([n]) => !filter || filter(n)).sort((x, y) => y[1] - x[1]);
  return rows[0] || null;
}
function allStatNames() {
  const st = ensureAwards().stats;
  return [...new Set([...Object.keys(st.goals), ...Object.keys(st.assists), ...Object.keys(st.cleanSheets), ...Object.keys(st.motm)])];
}
// Works out the current leaders for every individual award.
function computeAwardWinners() {
  const a = ensureAwards();
  const meta = (n) => a.meta[n]?.team || '';
  const out = [];
  const names = allStatNames();
  const ballon = topOf(Object.fromEntries(names.map((n) => [n, ballonScore(n)])));
  if (ballon && ballon[1] > 0) out.push({ key: 'ballondor', emoji: '🥇', label: "Ballon d'Or", winner: ballon[0], team: meta(ballon[0]), detail: `${ballon[1]} pts` });
  const boot = topOf(a.stats.goals);
  if (boot) out.push({ key: 'boot', emoji: '👟', label: 'Golden Boot', winner: boot[0], team: meta(boot[0]), detail: `${boot[1]} goals` });
  const play = topOf(a.stats.assists);
  if (play) out.push({ key: 'playmaker', emoji: '🎯', label: 'Playmaker Award', winner: play[0], team: meta(play[0]), detail: `${play[1]} assists` });
  const glove = topOf(a.stats.cleanSheets, (n) => a.meta[n]?.pos === 'GK');
  if (glove) out.push({ key: 'glove', emoji: '🧤', label: 'Golden Glove', winner: glove[0], team: meta(glove[0]), detail: `${glove[1]} clean sheets` });
  const def = topOf(a.stats.cleanSheets, (n) => a.meta[n]?.pos === 'DEF');
  if (def) out.push({ key: 'defender', emoji: '🛡️', label: 'Best Defender', winner: def[0], team: meta(def[0]), detail: `${def[1]} clean sheets` });
  const mid = topOf(Object.fromEntries(names.filter((n) => a.meta[n]?.pos === 'MID').map((n) => [n, ballonScore(n)])));
  if (mid && mid[1] > 0) out.push({ key: 'midfielder', emoji: '🎼', label: 'Midfielder of the Year', winner: mid[0], team: meta(mid[0]), detail: `${mid[1]} pts` });
  const motm = topOf(a.stats.motm);
  if (motm) out.push({ key: 'motm', emoji: '⭐', label: 'Man of the Season', winner: motm[0], team: meta(motm[0]), detail: `${motm[1]} MOTM awards` });
  const rookie = topOf(Object.fromEntries(names.filter((n) => !a.veterans[n]).map((n) => [n, ballonScore(n)])));
  if (rookie && rookie[1] > 0) out.push({ key: 'rookie', emoji: '🌱', label: 'Rookie of the Year', winner: rookie[0], team: meta(rookie[0]), detail: `${rookie[1]} pts` });
  const mgr = topOf(a.teamWins, (id) => getTeam(id));
  if (mgr) out.push({ key: 'manager', emoji: '🧑‍💼', label: 'Manager of the Year', winner: getTeam(mgr[0]).name, team: '', detail: `${mgr[1]} wins` });
  if (a.goalLog.length) {
    const g = a.goalLog[Math.floor(Math.random() * a.goalLog.length)];
    out.push({ key: 'puskas', emoji: '🚀', label: 'Puskás Award (Goal of the Season)', winner: g.player, team: g.team, detail: `vs ${g.opp}, ${g.minute}'` });
  }
  return out;
}
function awardLines(winners) {
  return winners.map((w) => `${w.emoji} **${w.label}** — ${w.winner}${w.team ? ` (${w.team})` : ''} · ${w.detail}`);
}
// Closes the season: archives winners, resets the stats, starts the next season.
function closeAwardsSeason() {
  const a = ensureAwards();
  const winners = computeAwardWinners();
  let key = String(a.season);
  if (a.history[key]) { let n = 2; while (a.history[`${key} (${n})`]) n++; key = `${key} (${n})`; }
  a.history[key] = winners;
  for (const n of allStatNames()) a.veterans[n] = true;
  a.stats = { goals: {}, assists: {}, cleanSheets: {}, motm: {} };
  a.teamWins = {}; a.goalLog = [];
  a.season = Math.max(a.season + 1, new Date().getFullYear());
  saveData(data);
  return { key, winners };
}
function rolloverSeasonIfNeeded() {
  const a = ensureAwards();
  if (a.season < new Date().getFullYear() && allStatNames().length) closeAwardsSeason();
  else if (a.season < new Date().getFullYear()) a.season = new Date().getFullYear();
}

const SQUAD_CAP = 16; // 11 starters worth of depth plus a bench for injuries/subs
const sizeChoices = [
  { name: 'World Cup style (48 teams, needs groups)', value: '48' },
  { name: 'Round of 32 (32 teams)', value: '32' }, { name: 'Round of 16 (16 teams)', value: '16' },
  { name: 'Quarterfinals (8 teams)', value: '8' }, { name: 'Semifinals (4 teams)', value: '4' },
];
const formatChoices = [
  { name: 'Knockout only', value: 'knockout' },
  { name: 'Group stage → knockout', value: 'groups_knockout' },
  { name: 'Group stage only (no bracket)', value: 'groups_only' },
];
const typeChoices = [
  { name: 'FIFA World Cup', value: 'worldcup' }, { name: 'Champions League', value: 'championsleague' },
  { name: 'Europa League', value: 'europaleague' }, { name: 'Copa América', value: 'copaamerica' },
  { name: 'UEFA Euros', value: 'euros' }, { name: 'Africa Cup of Nations', value: 'afcon' },
  { name: 'Custom', value: 'custom' },
];
const positionChoices = [
  { name: 'Goalkeeper (GK)', value: 'GK' }, { name: 'Defender (DEF)', value: 'DEF' },
  { name: 'Midfielder (MID)', value: 'MID' }, { name: 'Forward (FWD)', value: 'FWD' },
];
const shopChoices = [
  { name: 'Star Striker — +1 guaranteed goal next match', value: 'starstriker' },
  { name: "Iron Wall — -1 opponent's goals next match", value: 'ironwall' },
  { name: 'Lucky Charm — +1 head-start goal next match', value: 'luckycharm' },
  { name: 'Double Daily — next /daily pays double', value: 'doubledaily' },
];

const slashCommands = [
  new SlashCommandBuilder().setName('help').setDescription('List all commands.'),

  new SlashCommandBuilder().setName('team').setDescription('Manage your national team.')
    .addSubcommand((s) => s.setName('set').setDescription('Choose the country you represent.')
      .addStringOption((o) => o.setName('country').setDescription('Country name').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('profile').setDescription("View a team's profile.")
      .addUserOption((o) => o.setName('user').setDescription('Whose profile').setRequired(false))),

  new SlashCommandBuilder().setName('createplayer').setDescription('Create a custom player. Admin only.')
    .addStringOption((o) => o.setName('name').setDescription('Player name').setRequired(true))
    .addStringOption((o) => o.setName('position').setDescription('Position').setRequired(true).addChoices(...positionChoices))
    .addIntegerOption((o) => o.setName('rating').setDescription('Rating 40-99 (default random 60-90)').setRequired(false).setMinValue(40).setMaxValue(99)),

  new SlashCommandBuilder().setName('player').setDescription('Squad management.')
    .addSubcommand((s) => s.setName('sign').setDescription(`Sign a free-agent player to your squad (max ${SQUAD_CAP}).`)
      .addStringOption((o) => o.setName('name').setDescription('Player name').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('release').setDescription('Release a player from your squad back to free agency.')
      .addStringOption((o) => o.setName('name').setDescription('Player name').setRequired(true).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('squad').setDescription("View a team's squad.")
      .addUserOption((o) => o.setName('user').setDescription('Whose squad').setRequired(false)))
    .addSubcommand((s) => s.setName('list').setDescription('List free-agent players available to sign.'))
    .addSubcommand((s) => s.setName('transfer').setDescription('Transfer a player from your squad to someone else\'s.')
      .addStringOption((o) => o.setName('name').setDescription('Player name').setRequired(true).setAutocomplete(true))
      .addUserOption((o) => o.setName('to').setDescription('Who to transfer them to').setRequired(true))),

  new SlashCommandBuilder().setName('balance').setDescription('Check your coin balance.'),
  new SlashCommandBuilder().setName('daily').setDescription('Claim your daily coins.'),
  new SlashCommandBuilder().setName('leaderboard').setDescription('Top players.')
    .addStringOption((o) => o.setName('type').setDescription('Rank by').setRequired(true)
      .addChoices({ name: 'coins', value: 'coins' }, { name: 'trophies', value: 'trophies' }, { name: 'golden boot (goals)', value: 'goldenboot' }, { name: "ballon d'or", value: 'ballondor' }, { name: 'league table (W-D-L record)', value: 'record' }, { name: 'world ranking (top 100 countries)', value: 'worldranking' })),

  new SlashCommandBuilder().setName('purge').setDescription('Admins: bulk-delete messages in this channel, including very old ones.')
    .addSubcommand((s) => s.setName('start').setDescription('Start deleting messages (runs in the background).')
      .addIntegerOption((o) => o.setName('amount').setDescription('How many messages to delete (up to 500,000)').setRequired(true).setMinValue(1).setMaxValue(500000))
      .addIntegerOption((o) => o.setName('older_than_days').setDescription('Only messages at least this many days old (5 years = 1825). Empty = any age').setRequired(false).setMinValue(0))
      .addIntegerOption((o) => o.setName('newer_than_days').setDescription('Only messages at most this many days old. Empty = any age').setRequired(false).setMinValue(1))
      .addUserOption((o) => o.setName('from_user').setDescription('Only delete messages from this person').setRequired(false))
      .addStringOption((o) => o.setName('order').setDescription('Which messages first (default: oldest first)').setRequired(false)
        .addChoices({ name: 'oldest first', value: 'oldest' }, { name: 'newest first', value: 'newest' })))
    .addSubcommand((s) => s.setName('stop').setDescription('Stop the purge running in this channel.'))
    .addSubcommand((s) => s.setName('status').setDescription('Show the purge running in this channel.')),
  new SlashCommandBuilder().setName('sin-bin').setDescription('Match officials only: send a player to the sin bin for a spell.')
    .addSubcommand((s) => s.setName('start').setDescription('Send a player to the sin bin for a set time.')
      .addUserOption((o) => o.setName('player').setDescription('Who to send').setRequired(true))
      .addIntegerOption((o) => o.setName('minutes').setDescription('How long').setRequired(true)
        .addChoices({ name: '20 minutes', value: 20 }, { name: '40 minutes', value: 40 }, { name: '60 minutes', value: 60 }, { name: '90 minutes', value: 90 }))
      .addStringOption((o) => o.setName('reason').setDescription('Why').setRequired(false)))
    .addSubcommand((s) => s.setName('end').setDescription('Bring a player back on early.')
      .addUserOption((o) => o.setName('player').setDescription('Who to bring back').setRequired(true)))
    .addSubcommand((s) => s.setName('status').setDescription('List everyone currently in the sin bin here.')),
  new SlashCommandBuilder().setName('awards').setDescription("Ballon d'Or winners and yearly individual awards.")
    .addSubcommand((s) => s.setName('history').setDescription("Real Ballon d'Or winners, year by year.")
      .addIntegerOption((o) => o.setName('year').setDescription('Show one year (e.g. 2012) — leave empty for the full list').setRequired(false)))
    .addSubcommand((s) => s.setName('race').setDescription('Who is leading every award this season.'))
    .addSubcommand((s) => s.setName('winners').setDescription("Past winners of the bot's own awards.")
      .addStringOption((o) => o.setName('season').setDescription('Season (e.g. 2026) — leave empty for the latest').setRequired(false)))
    .addSubcommand((s) => s.setName('ceremony').setDescription('Hold the awards ceremony now and start a new season. Admin only.')),

  new SlashCommandBuilder().setName('commentary').setDescription('Match officials only: live commentary box for the broadcast desk.')
    .addStringOption((o) => o.setName('line').setDescription('Commentary line to broadcast').setRequired(false))
    .addUserOption((o) => o.setName('pundit').setDescription('Pundit to credit').setRequired(false))
    .addStringOption((o) => o.setName('guest_pundit').setDescription('Guest pundit\'s ID number').setRequired(false))
    .addStringOption((o) => o.setName('graphic').setDescription('Broadcast graphic to show').setRequired(false)
      .addChoices({ name: 'card', value: 'card' }, { name: 'var', value: 'var' }, { name: 'leaderboard', value: 'leaderboard' }, { name: 'awards', value: 'awards' }))
    .addUserOption((o) => o.setName('player').setDescription('Player for the graphic').setRequired(false))
    .addStringOption((o) => o.setName('detail').setDescription('Graphic detail (offense, table type, awards view)').setRequired(false)),
  new SlashCommandBuilder().setName('execute').setDescription('Match officials only: issue a dramatic sending-off (optionally with a timeout).')
    .addUserOption((o) => o.setName('user').setDescription('Who to execute').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Their crime').setRequired(false))
    .addIntegerOption((o) => o.setName('timeout_minutes').setDescription('Also time them out for this many minutes (0 = just the show)').setRequired(false)),

  new SlashCommandBuilder().setName('teamcreator').setDescription('Create a custom city/club team for league games (no country restriction).')
    .addSubcommand((s) => s.setName('create').setDescription('Create or rename your custom team.')
      .addStringOption((o) => o.setName('name').setDescription('Any team name you want').setRequired(true)))
    .addSubcommand((s) => s.setName('profile').setDescription("View a custom team's profile.")
      .addUserOption((o) => o.setName('user').setDescription('Whose team').setRequired(false))),

  new SlashCommandBuilder().setName('citymatch').setDescription('Play a league game between custom teams — no cooldown, no coins, just for fun.')
    .addUserOption((o) => o.setName('opponent').setDescription('Who to play').setRequired(true)),

  new SlashCommandBuilder().setName('matchsim').setDescription('Play a full animated friendly match against another team, or an AI opponent.')
    .addUserOption((o) => o.setName('opponent').setDescription('Who to play (leave blank to play an AI opponent instead)').setRequired(false))
    .addStringOption((o) => o.setName('difficulty').setDescription('AI difficulty (only used if no opponent is given)').setRequired(false)
      .addChoices({ name: 'Easy', value: 'easy' }, { name: 'Medium', value: 'medium' }, { name: 'Hard', value: 'hard' }, { name: 'Legendary', value: 'legendary' })),
  new SlashCommandBuilder().setName('penalty').setDescription('Take a 5-kick penalty shootout for coins.'),
  new SlashCommandBuilder().setName('var').setDescription('Call for a VAR review on your last result.'),
  new SlashCommandBuilder().setName('card').setDescription('Give someone a joke yellow or red card.')
    .addUserOption((o) => o.setName('user').setDescription('Who to card').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('The "offense"').setRequired(false)),
  new SlashCommandBuilder().setName('chant').setDescription("Generate your team's fan chant."),

  new SlashCommandBuilder().setName('shop').setDescription('Transfer market — spend coins on boosts.')
    .addSubcommand((s) => s.setName('view').setDescription('See what the market is selling.'))
    .addSubcommand((s) => s.setName('buy').setDescription('Buy an item.')
      .addStringOption((o) => o.setName('item').setDescription('Item to buy').setRequired(true).addChoices(...shopChoices))),

  new SlashCommandBuilder().setName('tournament').setDescription('Tournament commands.')
    .addSubcommand((s) => s.setName('create').setDescription('Create a new tournament. Admin only.')
      .addStringOption((o) => o.setName('type').setDescription('Tournament type').setRequired(true).addChoices(...typeChoices))
      .addStringOption((o) => o.setName('format').setDescription('Knockout only, groups then knockout, or groups only').setRequired(true).addChoices(...formatChoices))
      .addStringOption((o) => o.setName('prize').setDescription('Prize description').setRequired(true))
      .addStringOption((o) => o.setName('size').setDescription('Knockout bracket size (required unless format = groups only)').setRequired(false).addChoices(...sizeChoices))
      .addStringOption((o) => o.setName('name').setDescription('Custom name (only used if type = Custom)').setRequired(false))
      .addRoleOption((o) => o.setName('prize_role').setDescription('Role to award the champion').setRequired(false)))
    .addSubcommand((s) => s.setName('join').setDescription('Join the open tournament.'))
    .addSubcommand((s) => s.setName('leave').setDescription('Leave the open tournament.'))
    .addSubcommand((s) => s.setName('addai').setDescription('Fill empty registration slots with AI teams. Admin only.')
      .addIntegerOption((o) => o.setName('count').setDescription('How many AI teams to add').setRequired(true).setMinValue(1).setMaxValue(48))
      .addStringOption((o) => o.setName('difficulty').setDescription('AI difficulty').setRequired(false)
        .addChoices({ name: 'Easy', value: 'easy' }, { name: 'Medium', value: 'medium' }, { name: 'Hard', value: 'hard' }, { name: 'Legendary', value: 'legendary' })))
    .addSubcommand((s) => s.setName('creategroups').setDescription('Split registered teams into groups. Admin only.')
      .addIntegerOption((o) => o.setName('num_groups').setDescription('How many groups (12 = World Cup style, 4 teams each)').setRequired(true).setMinValue(1).setMaxValue(16)))
    .addSubcommand((s) => s.setName('playgroups').setDescription('Simulate all remaining group-stage matches. Admin only.'))
    .addSubcommand((s) => s.setName('standings').setDescription('View group stage standings.'))
    .addSubcommand((s) => s.setName('advancegroups').setDescription('Advance top teams from groups into the knockout bracket. Admin only.')
      .addIntegerOption((o) => o.setName('top').setDescription('How many teams advance per group').setRequired(true).setMinValue(1).setMaxValue(4))
      .addIntegerOption((o) => o.setName('best_extra').setDescription('Extra best next-placed teams (e.g. 8 best third-placed with top 2)').setRequired(false).setMinValue(0).setMaxValue(16)))
    .addSubcommand((s) => s.setName('finish').setDescription('End a "groups only" tournament and crown the champion from the final standings. Admin only.'))
    .addSubcommand((s) => s.setName('start').setDescription('Skip groups and start the knockout bracket directly. Admin only.'))
    .addSubcommand((s) => s.setName('bracket').setDescription('View the current knockout bracket.'))
    .addSubcommand((s) => s.setName('status').setDescription('View tournament status.'))
    .addSubcommand((s) => s.setName('end').setDescription('Cancel the current tournament. Admin only.')),

  new SlashCommandBuilder().setName('jobadmin').setDescription('Admins: configure the jobs, applications and vacation system.'),

  new SlashCommandBuilder().setName('job').setDescription('Apply for a job here, or check your current one.')
    .addSubcommand((s) => s.setName('apply').setDescription('Apply for a job on this server.'))
    .addSubcommand((s) => s.setName('status').setDescription('See your current job and boss.')),

  new SlashCommandBuilder().setName('boss').setDescription('For bosses: manage the employees who report to you.')
    .addSubcommand((s) => s.setName('give-coins').setDescription('Give one of your employees some coins.')
      .addUserOption((o) => o.setName('employee').setDescription('Who to pay').setRequired(true))
      .addIntegerOption((o) => o.setName('amount').setDescription('How many coins').setRequired(true).setMinValue(1)))
    .addSubcommand((s) => s.setName('promote').setDescription('Move one of your employees to a different job role.')
      .addUserOption((o) => o.setName('employee').setDescription('Who to promote').setRequired(true))
      .addRoleOption((o) => o.setName('role').setDescription('Their new job role (must be set up in /jobadmin)').setRequired(true)))
    .addSubcommand((s) => s.setName('fire').setDescription('Let go of one of your employees.')
      .addUserOption((o) => o.setName('employee').setDescription('Who to fire').setRequired(true))),

  new SlashCommandBuilder().setName('raise').setDescription('Ask your boss for a raise.')
    .addSubcommand((s) => s.setName('request').setDescription('Send your boss a raise request.')
      .addStringOption((o) => o.setName('reason').setDescription('Why you deserve it').setRequired(false))),

  new SlashCommandBuilder().setName('vacation').setDescription('Ask your boss for time off.')
    .addSubcommand((s) => s.setName('request').setDescription('Send your boss a vacation request.')
      .addStringOption((o) => o.setName('reason').setDescription('Reason for the time off').setRequired(false))),

  // ---------- FlagsDex ----------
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
    .addSubcommand((s) => s.setName('rarities').setDescription('See every rarity tier, from rarest to most common.')),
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

const SHOP_PRICES = { starstriker: 80, ironwall: 80, luckycharm: 120, doubledaily: 50 };
const DAILY_AMOUNT = 250000;
const VAR_OUTCOMES = [
  '🟩 VAR confirms the original decision. No change.',
  '🟥 VAR overturns it! That result is getting reviewed by the panel.',
  '📺 VAR is taking a while... the referee is checking the monitor... decision stands.',
  '🎥 After a lengthy review, VAR sides with the referee. Play on.',
];
const CHANTS = [
  '🎶 Ohhh {team}, we love you! 🎶', '🎶 {team}, {team}, {team}! 🎶',
  '🎶 We are the {team}, the mighty mighty {team}! 🎶',
  '🎶 Que sera sera, whatever will be, {team} in the final, {team} in the final! 🎶',
  '🎶 Allez, allez, allez! {team} till we die! 🎶',
];
const CARD_QUOTES = { yellow: ['a reckless challenge', 'excessive celebrating', 'dissent', 'time-wasting'], red: ['a two-footed lunge', 'violent conduct', 'denying a clear goalscoring opportunity'] };

// ============================================================
// PURGE — deletes lots of messages, including ones older than 14 days
// (which Discord's bulk-delete refuses), one by one at the speed Discord
// allows. 80,000+ messages takes HOURS — Discord rate-limits deletions —
// so it runs in the background with a live progress message.
// Oldest-first mode pages up from the very first message in the channel, so
// "older than 5 years" jumps straight to the old stuff instead of scanning
// everything newer first.
// ============================================================
const purgeJobs = new Map(); // channelId -> job
const BULK_MAX_AGE_MS = 13.5 * 24 * 3600 * 1000; // bulkDelete only works under 14 days
const snowflakeCmp = (a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'under a minute';
  if (m < 90) return `${m} min`;
  return `${(m / 60).toFixed(1)} hours`;
}
// Only these Discord users may run /purge (separate from the owner list).
// How many single deletes are kept in flight at once. Discord's own rate limit
// is the real ceiling (about 5 deletions/second per channel); keeping many
// queued just means the bot never sits idle waiting between them.
const PURGE_PARALLEL = 30;
const PURGE_USER_IDS = new Set(['1222684836091658330', '1198527966972477505']);
async function runPurge(channel, job) {
  const startedAt = Date.now();
  // Everything the purge reports is PRIVATE to whoever started it: live
  // progress goes into their ephemeral reply (Discord only lets a bot edit
  // that for ~15 minutes), and the final result is an ephemeral follow-up —
  // or, if the job outlasted the 15 minutes, a DM. Nothing is posted publicly.
  const tokenValid = () => Date.now() - job.interaction.createdTimestamp < 14 * 60 * 1000;
  let lastEdit = 0;
  const progressText = (final) => {
    const elapsed = Date.now() - startedAt;
    const rate = job.deleted / Math.max(1, elapsed / 1000);
    const left = Math.max(0, job.amount - job.deleted);
    const eta = rate > 0 && !final ? ` · ~${fmtDuration((left / rate) * 1000)} left` : '';
    return `🧹 **Purge ${final || 'running'}** — deleted **${job.deleted.toLocaleString()}** / ${job.amount.toLocaleString()} (scanned ${job.scanned.toLocaleString()}, skipped ${job.skipped.toLocaleString()})${final ? '' : ` · ${rate.toFixed(1)}/sec${eta}`}`;
  };
  const edit = async (force) => {
    if (!force && Date.now() - lastEdit < 15000) return;
    lastEdit = Date.now();
    if (tokenValid()) await job.interaction.editReply({ content: progressText(), components: [] }).catch(() => {});
  };
  const DISCORD_EPOCH = 1420070400000n;
  const snowflakeAt = (ts) => String((BigInt(Math.max(0, Math.floor(ts))) - DISCORD_EPOCH) << 22n);
  // Jump straight to the part of the channel inside the age range
  let cursor;
  if (job.newestFirst) cursor = job.olderCutoffMs < Date.now() ? snowflakeAt(job.olderCutoffMs + 1000) : undefined;
  else cursor = job.newerCutoffMs > 0 ? snowflakeAt(job.newerCutoffMs - 1000) : '0';
  let reason = 'finished';
  try {
    const fetchPage = (c) => {
      const opts = { limit: 100 };
      if (job.newestFirst) { if (c) opts.before = c; } else opts.after = c;
      return channel.messages.fetch(opts);
    };
    let pending = fetchPage(cursor);
    outer: while (!job.cancel && job.deleted < job.amount) {
      const batch = await pending;
      if (!batch.size) { reason = 'reached the end of the channel'; break; }
      const msgs = [...batch.values()].sort((a, b) => snowflakeCmp(a.id, b.id));
      cursor = job.newestFirst ? msgs[0].id : msgs[msgs.length - 1].id;
      // Start downloading the next page NOW so fetching overlaps with deleting
      pending = fetchPage(cursor);
      pending.catch(() => {});
      const todo = [];
      for (const m of job.newestFirst ? [...msgs].reverse() : msgs) {
        job.scanned++;
        if (m.createdTimestamp > job.olderCutoffMs) {
          if (!job.newestFirst) { reason = 'reached the end of the age range'; todo.push(null); break; }
          job.skipped++; continue; // newest-first: keep scanning down into the range
        }
        if (m.createdTimestamp < job.newerCutoffMs) {
          if (job.newestFirst) { reason = 'reached the end of the age range'; todo.push(null); break; }
          job.skipped++; continue;
        }
        if (m.pinned || job.skipIds.has(m.id) || (job.userId && m.author?.id !== job.userId)) { job.skipped++; continue; }
        if (job.deleted + todo.length >= job.amount) break;
        todo.push(m);
      }
      const reachedLimit = todo[todo.length - 1] === null;
      const list = todo.filter(Boolean);
      const young = list.filter((m) => Date.now() - m.createdTimestamp < BULK_MAX_AGE_MS);
      const old = list.filter((m) => Date.now() - m.createdTimestamp >= BULK_MAX_AGE_MS);
      if (young.length > 1) {
        const res = await channel.bulkDelete(young.map((m) => m.id), true).catch(() => null);
        job.deleted += res ? res.size : 0;
        if (res) { for (const m of young) if (!res.has(m.id)) old.push(m); } else old.push(...young);
      } else old.push(...young);
      // Old messages one at a time (a few in parallel; discord.js queues around the rate limit)
      for (let i = 0; i < old.length && !job.cancel; i += PURGE_PARALLEL) {
        const results = await Promise.allSettled(old.slice(i, i + PURGE_PARALLEL).map((m) => m.delete()));
        for (const r of results) {
          if (r.status === 'fulfilled') job.deleted++;
          else if (r.reason?.code === 10008) job.skipped++; // already gone
          else if (r.reason?.code === 50013 || r.reason?.code === 50001) { reason = 'the bot lacks permission (needs Manage Messages + Read Message History)'; job.cancel = true; break; }
          else job.skipped++;
        }
        await edit(false);
      }
      await edit(false);
      if (reachedLimit) break outer;
    }
    if (job.cancel && reason === 'finished') reason = 'stopped';
    if (!job.cancel && job.deleted >= job.amount) reason = 'reached the amount requested';
  } catch (err) {
    console.error('purge failed:', err);
    reason = `stopped by an error (${err.message || err})`;
  }
  purgeJobs.delete(channel.id);
  const summary = `✅ Purge ${reason}. Deleted **${job.deleted.toLocaleString()}** message(s) in ${fmtDuration(Date.now() - startedAt)} (skipped ${job.skipped.toLocaleString()}).`;
  if (tokenValid()) await job.interaction.followUp({ content: summary, ephemeral: true }).catch(() => {});
  else await job.interaction.user.send(summary).catch(() => {});
}

// ============================================================
// /sin-bin — "detention": strip someone's roles, give them a holding
// role that can only see one channel, then restore their old roles once
// the time is up. Works in ANY server the bot is in — only these two
// Discord user ids may run it (separate from every other permission list).
// Expiry is tracked by a stored timestamp and checked on a timer rather
// than with setTimeout, so a Render restart never loses track of who's
// still supposed to be held — the next sweep just picks it back up.
// ============================================================
const SIN_BIN_USER_IDS = new Set(['1198527966972477505', '1222684836091658330']);
const DETENTION_HOME_GUILD_ID = '1324059331406069872'; // reuses this exact channel there
const DETENTION_HOME_CHANNEL_ID = '1532789706717401169';
const DETENTION_CHANNEL_NAME = 'sin-bin'; // auto-created with this name in any other server
const DETENTION_ROLE_NAME = 'Sin Bin';

// Finds (or creates) this server's holding channel. The one configured
// server reuses its existing channel; any other server gets one created
// on first use, hidden from everyone by default.
async function getOrCreateDetentionChannel(guild) {
  if (guild.id === DETENTION_HOME_GUILD_ID) {
    const home = guild.channels.cache.get(DETENTION_HOME_CHANNEL_ID);
    if (home) return home;
  }
  let channel = guild.channels.cache.find((c) => c.name === DETENTION_CHANNEL_NAME && c.isTextBased?.());
  if (channel) return channel;
  channel = await guild.channels.create({
    name: DETENTION_CHANNEL_NAME,
    reason: 'Holding channel for /sin-bin',
    permissionOverwrites: [{ id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel] }],
  });
  return channel;
}

// Finds the Sin Bin role, or creates it and locks it out of every
// channel except the holding channel. Only does that channel setup once
// per server (when the role is first created) — later calls just reuse it.
async function getOrCreateDetentionRole(guild, detentionChannel) {
  let role = guild.roles.cache.find((r) => r.name === DETENTION_ROLE_NAME);
  if (role) return role;
  role = await guild.roles.create({
    name: DETENTION_ROLE_NAME, color: 0x2c2f33, mentionable: false, permissions: [],
    reason: 'Holding role for /sin-bin',
  });
  for (const [, channel] of guild.channels.cache) {
    try {
      if (channel.id === detentionChannel.id) {
        await channel.permissionOverwrites.edit(role, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true });
      } else if (channel.permissionOverwrites) {
        await channel.permissionOverwrites.edit(role, { ViewChannel: false });
      }
    } catch (err) { console.error(`Sin bin: couldn't set up channel ${channel.id}:`, err.message || err); }
  }
  return role;
}

// Restores whoever `userId` was before being sent down and clears their
// record. Safe to call twice (e.g. a manual /sin-bin end racing the sweep).
async function releaseFromDetention(guild, userId, reasonNote) {
  const store = (data.guilds[guild.id] ??= newGuildStore());
  const record = store.detentions[userId];
  if (!record) return false;
  delete store.detentions[userId];
  saveData(data);
  try {
    const member = await guild.members.fetch(userId);
    const role = guild.roles.cache.find((r) => r.name === DETENTION_ROLE_NAME);
    const kept = member.roles.cache.filter((r) => r.managed || !r.editable).map((r) => r.id);
    const restore = record.originalRoleIds.filter((id) => guild.roles.cache.has(id));
    const finalIds = [...new Set([...kept, ...restore])].filter((id) => !role || id !== role.id);
    await member.roles.set(finalIds, reasonNote || 'Sin bin spell over — roles restored');
  } catch (err) { console.error(`Sin bin: couldn't restore ${userId}:`, err.message || err); }
  return true;
}

// Periodic sweep across every server the bot is in — each one's holdings
// are stored under data.guilds[gid].detentions, so this doesn't need the
// AsyncLocalStorage context; it reads/writes those stores directly.
async function sweepDetentions() {
  const now = Date.now();
  for (const [gid, guild] of client.guilds.cache) {
    const store = data.guilds[gid];
    if (!store?.detentions) continue;
    for (const userId of Object.keys(store.detentions)) {
      if (store.detentions[userId].endsAt <= now) await releaseFromDetention(guild, userId, 'Sin bin spell over');
    }
  }
}
setInterval(() => { sweepDetentions().catch((err) => console.error('Sin bin sweep failed:', err)); }, 30 * 1000);

// ============================================================
// Jobs / employment system: /jobadmin (admin panel), /job apply,
// /boss (give-coins / promote / fire), /raise request, /vacation request.
//
// Jobs ARE Discord roles — data.jobs maps a roleId to { name, pay }, and an
// "employee" record (data.employees[userId] = { roleId, bossId, hiredAt })
// is created when an admin hires someone from their application. Only
// roles added in /jobadmin can be used to hire/promote.
//
// Raise and vacation requests go to the employee's boss by DM, since a
// boss should be able to act on them without being glued to a channel.
// Because a DM has no guildId, those DM button customIds carry the guild
// id explicitly (ja_raise_yes:<guildId>:<employeeId>) and their handlers
// read data.guilds[guildId] directly instead of relying on the per-
// interaction guild context (which would resolve to the wrong — global —
// store for a DM interaction).
// ============================================================
const VACATION_DURATIONS = [
  { label: '25 minutes', ms: 25 * 60000 },
  { label: '1 hour', ms: 60 * 60000 },
  { label: '2 hours', ms: 2 * 60 * 60000 },
  { label: '4 hours', ms: 4 * 60 * 60000 },
  { label: '8 hours', ms: 8 * 60 * 60000 },
  { label: '12 hours', ms: 12 * 60 * 60000 },
  { label: '1 day', ms: 24 * 60 * 60000 },
  { label: '2 days', ms: 2 * 24 * 60 * 60000 },
  { label: '3 days', ms: 3 * 24 * 60 * 60000 },
  { label: '5 days', ms: 5 * 24 * 60 * 60000 },
  { label: '1 week', ms: 7 * 24 * 60 * 60000 },
];

// ---------- /jobadmin panel payloads ----------
function jobadminMainPayload() {
  const embed = new EmbedBuilder().setTitle('⚙️ Jobs Admin Panel').setColor(0x5865f2).setDescription('Pick a category below.');
  const select = new StringSelectMenuBuilder().setCustomId('ja_nav').setPlaceholder('Choose a category').addOptions(
    { label: 'Manage Job Roles', value: 'jobs', emoji: '💼' },
    { label: 'Manage Application Questions', value: 'questions', emoji: '❓' },
    { label: 'Set Applications Channel', value: 'appchannel', emoji: '📨' },
    { label: 'Set Vacation Log Channel', value: 'vacchannel', emoji: '🏖️' },
  );
  return { content: '', embeds: [embed], components: [new ActionRowBuilder().addComponents(select)] };
}
function jobadminBackRow() {
  return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('ja_back').setLabel('⬅️ Back').setStyle(ButtonStyle.Secondary));
}
// NOTE: these take the resolved per-guild `store` object directly rather
// than reading data.jobs/data.jobQuestions (the AsyncLocalStorage-backed
// accessors) because they're also called from inside the /jobadmin
// panel's long-lived button/select collector — a `.on('collect', ...)`
// callback runs from discord.js's own internal listener, not from inside
// this bot's guildContext.run() wrapper, so the per-guild ALS context
// isn't active there. A plain object reference has no such issue.
function jobadminJobsPayload(store) {
  const entries = Object.entries(store.jobs);
  const lines = entries.length
    ? entries.map(([rid, j]) => `<@&${rid}> — **${j.name}**${j.pay ? ` (${j.pay.toLocaleString()} coins)` : ''}`).join('\n')
    : '_No job roles configured yet._';
  const embed = new EmbedBuilder().setTitle('💼 Job Roles').setColor(0x5865f2).setDescription(lines.slice(0, 4000));
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ja_jobs_add').setLabel('➕ Add').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('ja_jobs_remove').setLabel('➖ Remove').setStyle(ButtonStyle.Danger).setDisabled(!entries.length),
  );
  return { content: '', embeds: [embed], components: [row, jobadminBackRow()] };
}
function jobadminQuestionsPayload(store) {
  const qs = store.jobQuestions;
  const lines = qs.length
    ? qs.map((q, i) => `**${i + 1}.** ${q.label} _(${q.type})_${q.options ? ` — ${q.options.join(', ')}` : ''}`).join('\n')
    : '_No application questions configured yet._';
  const embed = new EmbedBuilder().setTitle('❓ Application Questions').setColor(0x5865f2).setDescription(lines.slice(0, 4000));
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ja_questions_add').setLabel('➕ Add').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('ja_questions_remove').setLabel('➖ Remove').setStyle(ButtonStyle.Danger).setDisabled(!qs.length),
  );
  return { content: '', embeds: [embed], components: [row, jobadminBackRow()] };
}

// ---------- /job apply — per-question components ----------
function questionPrompt(q, idx, total) { return `**Question ${idx + 1}/${total}:** ${q.label}`; }
function questionComponents(q) {
  if (q.type === 'paragraph') {
    return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('ja_apply_answer_btn').setLabel('✏️ Answer').setStyle(ButtonStyle.Primary))];
  }
  if (q.type === 'choice') {
    return [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId('ja_apply_choice').setPlaceholder('Pick one')
        .addOptions(q.options.map((opt, idx) => ({ label: opt.slice(0, 100), value: String(idx) }))),
    )];
  }
  // one-click buttons, 5 per row
  const rows = [];
  for (let i = 0; i < q.options.length; i += 5) {
    rows.push(new ActionRowBuilder().addComponents(
      q.options.slice(i, i + 5).map((opt, j) => new ButtonBuilder().setCustomId(`ja_apply_btn:${i + j}`).setLabel(opt.slice(0, 80)).setStyle(ButtonStyle.Primary)),
    ));
  }
  return rows;
}

// ---------- Hire/Reject buttons posted to the applications channel ----------
// Runs inside the same guild context as the original button click (the
// admin clicking Hire/Reject in the applications channel), so the normal
// per-guild accessors (data.jobs, data.employees, …) already point at the
// right server.
async function handleJobApplicationReview(interaction) {
  const guild = interaction.guild;
  if (!guild || !interaction.member.permissions.has(PermissionsBitField.Flags.Administrator)) {
    await interaction.reply({ content: '🟥 Admins only.', ephemeral: true }).catch(() => {});
    return;
  }
  const match = interaction.customId.match(/^ja_(hire|reject):(\d+)$/);
  if (!match) return;
  const [, action, applicantId] = match;
  if (action === 'reject') {
    await interaction.update({ components: [] }).catch(() => {});
    const applicant = await guild.members.fetch(applicantId).catch(() => null);
    if (applicant) await applicant.send(`Your job application in **${guild.name}** was rejected.`).catch(() => {});
    return;
  }
  const jobEntries = Object.entries(data.jobs);
  if (!jobEntries.length) { await interaction.reply({ content: 'No job roles are configured yet — add one with `/jobadmin` first.', ephemeral: true }); return; }
  const roleRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('pick').setPlaceholder('Pick a job role')
      .addOptions(jobEntries.slice(0, 25).map(([roleId, job]) => ({ label: job.name.slice(0, 100), value: roleId }))),
  );
  const reply = await interaction.reply({ content: 'Step 1/2 — pick the job role to hire them into:', components: [roleRow], ephemeral: true, fetchReply: true });
  let roleClick;
  try { roleClick = await reply.awaitMessageComponent({ filter: (i) => i.user.id === interaction.user.id, time: 120000 }); }
  catch { await interaction.editReply({ content: 'Timed out.', components: [] }).catch(() => {}); return; }
  const chosenRoleId = roleClick.values[0];
  const bossRow = new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId('pick').setPlaceholder('Pick their boss'));
  await roleClick.update({ content: 'Step 2/2 — pick their boss:', components: [bossRow] });
  let bossClick;
  try { bossClick = await reply.awaitMessageComponent({ filter: (i) => i.user.id === interaction.user.id, time: 120000 }); }
  catch { await interaction.editReply({ content: 'Timed out.', components: [] }).catch(() => {}); return; }
  const bossId = bossClick.values[0];
  const role = guild.roles.cache.get(chosenRoleId);
  const applicant = await guild.members.fetch(applicantId).catch(() => null);
  if (!applicant) { await bossClick.update({ content: '❌ That applicant is no longer in the server.', components: [] }); return; }
  try { await applicant.roles.add(chosenRoleId, 'Hired via /job apply'); }
  catch (err) { await bossClick.update({ content: `❌ Couldn't assign the role (${err.message || err}).`, components: [] }); return; }
  data.employees[applicantId] = { roleId: chosenRoleId, bossId, hiredAt: Date.now() };
  saveData(data);
  await bossClick.update({ content: `✅ **${applicant.user.username}** hired as **${role?.name || 'the role'}**, reporting to <@${bossId}>.`, components: [] });
  await applicant.send(`🎉 You were hired in **${guild.name}** as **${role?.name || 'a new role'}**! Your boss is <@${bossId}>.`).catch(() => {});
  await interaction.message.edit({ components: [] }).catch(() => {}); // strip buttons off the original public post
}

// ---------- Raise/vacation decision buttons, sent to the boss by DM ----------
// These run OUTSIDE any guild context (a DM has no guildId), so they
// resolve the right server's store explicitly via the guildId embedded in
// the customId, rather than the normal per-guild accessors.
async function handleRaiseDecision(interaction) {
  const m = interaction.customId.match(/^ja_raise_(yes|no):(\d+):(\d+)$/);
  if (!m) return;
  const [, decision, guildId, employeeId] = m;
  const store = (data.guilds[guildId] ??= newGuildStore());
  const emp = store.employees[employeeId];
  const guild = client.guilds.cache.get(guildId);
  if (!emp || emp.bossId !== interaction.user.id) {
    await interaction.update({ content: 'This request is no longer valid for you.', components: [] }).catch(() => {});
    return;
  }
  if (decision === 'no') {
    await interaction.update({ content: '❌ You denied this raise request.', components: [] });
    const emMember = guild ? await guild.members.fetch(employeeId).catch(() => null) : null;
    if (emMember) await emMember.send(`Your raise request${guild ? ` in **${guild.name}**` : ''} was denied.`).catch(() => {});
    return;
  }
  const modal = new ModalBuilder().setCustomId('ja_raise_amount_modal').setTitle('Raise amount')
    .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('amount').setLabel('Coins to add').setStyle(TextInputStyle.Short).setRequired(true).setPlaceholder('e.g. 5000')));
  await interaction.showModal(modal);
  let submitted;
  try { submitted = await interaction.awaitModalSubmit({ filter: (m2) => m2.user.id === interaction.user.id, time: 120000 }); }
  catch { return; }
  const amount = Math.max(0, parseInt((submitted.fields.getTextInputValue('amount') || '').replace(/[^0-9]/g, ''), 10) || 0);
  if (!amount) { await submitted.update({ content: "❌ That's not a valid amount — nothing was added.", components: [] }); return; }
  store.coins[employeeId] = (store.coins[employeeId] || 0) + amount;
  saveData(data);
  await submitted.update({ content: `✅ Added **${amount.toLocaleString()}** coins.`, components: [] });
  const emMember = guild ? await guild.members.fetch(employeeId).catch(() => null) : null;
  if (emMember) await emMember.send(`🎉 Your raise request${guild ? ` in **${guild.name}**` : ''} was approved — **${amount.toLocaleString()}** coins added!`).catch(() => {});
}
async function handleVacationDecision(interaction) {
  const m = interaction.customId.match(/^ja_vac_(yes|no):(\d+):(\d+)$/);
  if (!m) return;
  const [, decision, guildId, employeeId] = m;
  const store = (data.guilds[guildId] ??= newGuildStore());
  const emp = store.employees[employeeId];
  const guild = client.guilds.cache.get(guildId);
  if (!emp || emp.bossId !== interaction.user.id) {
    await interaction.update({ content: 'This request is no longer valid for you.', components: [] }).catch(() => {});
    return;
  }
  if (decision === 'no') {
    await interaction.update({ content: '❌ You denied this vacation request.', components: [] });
    const emMember = guild ? await guild.members.fetch(employeeId).catch(() => null) : null;
    if (emMember) await emMember.send(`Your vacation request${guild ? ` in **${guild.name}**` : ''} was denied.`).catch(() => {});
    return;
  }
  const select = new StringSelectMenuBuilder().setCustomId('pick').setPlaceholder('Pick a duration')
    .addOptions(VACATION_DURATIONS.map((d, idx) => ({ label: d.label, value: String(idx) })));
  await interaction.update({ content: 'Pick how long to approve:', components: [new ActionRowBuilder().addComponents(select)] });
  let picked;
  try { picked = await interaction.message.awaitMessageComponent({ filter: (i) => i.user.id === interaction.user.id, time: 120000 }); }
  catch { await interaction.editReply({ content: 'Timed out — no vacation was granted.', components: [] }).catch(() => {}); return; }
  const dur = VACATION_DURATIONS[parseInt(picked.values[0], 10)];
  await picked.update({ content: `✅ Approved **${dur.label}** of vacation.`, components: [] });
  const emMember = guild ? await guild.members.fetch(employeeId).catch(() => null) : null;
  if (emMember) await emMember.send(`🏖️ Your vacation request${guild ? ` in **${guild.name}**` : ''} was approved for **${dur.label}**.`).catch(() => {});
  if (guild && store.vacationLogChannelId) {
    const logChannel = guild.channels.cache.get(store.vacationLogChannelId);
    if (logChannel?.isTextBased?.()) {
      const endsAt = Date.now() + dur.ms;
      await logChannel.send({
        embeds: [new EmbedBuilder().setTitle('🏖️ Vacation Approved').setColor(0x1abc9c).addFields(
          { name: 'Employee', value: `<@${employeeId}>`, inline: true },
          { name: 'Approved by', value: `<@${interaction.user.id}>`, inline: true },
          { name: 'Duration', value: dur.label, inline: true },
          { name: 'Ends', value: `<t:${Math.floor(endsAt / 1000)}:F>`, inline: false },
        )],
      }).catch(() => {});
    }
  }
}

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

function flagImageUrl(code) {
  if (typeof code === 'string' && code.startsWith('hist:')) {
    const h = HISTORICAL_FLAGS.find((x) => x.code === code);
    // ?width=320 asks MediaWiki's FilePath redirect for a rendered PNG at
    // that size (these source files are .svg, which neither Discord's
    // embed preview nor @napi-rs/canvas's loadImage can decode directly).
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
  return [...COUNTRIES, ...HISTORICAL_FLAGS, ...Object.values(data.flagCustom)].find((c) => normalizeGuess(c.name) === targetNorm) || null;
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
  if (!flagRuntime.has(guildId)) flagRuntime.set(guildId, { pendingByMessage: new Map(), nextSpawnAt: 0 });
  return flagRuntime.get(guildId);
}
// Random delay in ms until the next spawn, per the server's configured
// minMinutes-maxMinutes window (default 10-15 minutes).
function nextSpawnDelayMs(cfg) {
  const min = Math.max(1, cfg.minMinutes ?? 10);
  const max = Math.max(min, cfg.maxMinutes ?? 15);
  return (min + Math.random() * (max - min)) * 60 * 1000;
}
// Active trade sessions, also runtime-only (same reasoning as purgeJobs).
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
  if (typeof code === 'string' && code.startsWith('hist:')) return HISTORICAL_TIER;
  const w = countryWeight(code);
  return RARITY_TIERS.find((t) => w >= t.minWeight && w <= t.maxWeight) || RARITY_TIERS[RARITY_TIERS.length - 1];
}
// How much a caught instance is "worth" — its tier's base value, tripled
// for a shiny catch and doubled again if it came from a running event
// (so an event-sourced catch — "Tanzania, from the Christmas event" — is
// worth noticeably more than an ordinary one of the same country).
function flagValue(inst) {
  const tier = rarityTierFor(inst.code);
  let value = tier.value;
  if (inst.special) value *= 3;
  if (inst.fromEvent) value *= 2;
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
  return { hp: Math.round(base.hp * mult), atk: Math.round(base.atk * mult) };
}

// Every single catchable flag also gets its own numbered rank — T1 is the
// single rarest flag in the whole dex, T<total> the single most common —
// on top of (not instead of) the 6 named tiers above. Historical flags
// are rarer than any normal country (they never spawn on their own), so
// they always take the lowest numbers; the rest are ranked by spawn
// weight, rarest (lowest weight) first. Recomputed on demand — cheap
// enough (a few hundred entries) that there's no need to cache it.
function computeTierRanking() {
  const historicalCodes = HISTORICAL_FLAGS.map((h) => h.code);
  // Custom flags (`/flagsadmin custom create`) sit in the normal weighted
  // ladder alongside real countries, not the Mythic historical bucket —
  // only the true historical catalog gets that.
  const countryCodes = [...COUNTRIES, ...Object.values(data.flagCustom)]
    .sort((a, b) => countryWeight(a.code) - countryWeight(b.code) || a.name.localeCompare(b.name))
    .map((c) => c.code);
  return [...historicalCodes, ...countryCodes];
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

async function spawnFlag(guild, channelId, forcedCountry, forcedSpecial) {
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
  const embed = new EmbedBuilder().setTitle('🌍 A wild flag appeared!').setDescription(tipLine + eventLine).setColor(0x2ecc71).setImage('attachment://flag.png');
  let files = [];
  const pixelated = await renderPixelatedFlag(country.code);
  if (pixelated) {
    files = [new AttachmentBuilder(pixelated, { name: 'flag.png' })];
  } else {
    embed.setImage(flagImageUrl(country.code)).setDescription(`${tipLine}\n_(install @napi-rs/canvas for a blurred guessing image)_${eventLine}`);
  }
  const msg = await channel.send({ embeds: [embed], files, components: [flagSpawnButtonsRow()] }).catch(() => null);
  if (!msg) return;
  getFlagRuntime(guild.id).pendingByMessage.set(msg.id, { code: country.code, name: country.name, special, fromEvent: country.fromEvent || null, messageId: msg.id, channelId, spawnedAt: Date.now() });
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
  const instance = { id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, code: pending.code, name: pending.name, special: pending.special, fromEvent: pending.fromEvent || null, caughtAt: Date.now(), favorite: false };
  list.push(instance);
  const newlyUnlocked = checkAchievements(uid);
  saveData(data);
  const tier = rarityTierFor(instance.code);
  const value = flagValue(instance);
  const tmpl = instance.fromEvent ? data.flagEvents[instance.fromEvent] : null;
  const lines = [pending.special ? 'A **shiny** catch — lucky!' : 'Added to their collection.'];
  lines.push(`${tier.emoji} **${tier.name}** — worth **${value}**.`);
  if (instance.fromEvent) lines.push(`📅 From the **${instance.fromEvent}** event!${tmpl?.flavor ? ` _${tmpl.flavor}_` : ''}`);
  const embed = new EmbedBuilder().setTitle(`${pending.special ? '✨ ' : ''}${user.username} caught ${pending.name}!`)
    .setThumbnail(flagImageUrl(pending.code)).setColor(pending.special ? 0xf1c40f : 0x3498db)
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
        if (runtime.pendingByMessage.size) return; // don't let natural spawning pile more on top of an uncaught flag (an admin force-spawn can still do that on purpose)
        if (!runtime.nextSpawnAt) { runtime.nextSpawnAt = Date.now() + nextSpawnDelayMs(cfg); return; } // just enabled — schedule the first one, don't spawn instantly
        if (Date.now() < runtime.nextSpawnAt) return;
        runtime.nextSpawnAt = Date.now() + nextSpawnDelayMs(cfg);
        await spawnFlag(guild, cfg.channelId);
      } catch (err) { console.error('Scheduled flag spawn failed:', err); }
    });
  }
}, 20 * 1000);

function flagInstanceLabel(inst) { return `${inst.special ? '✨ ' : ''}${inst.name} (#${inst.id.slice(-5)})`; }
function findAnyFlagByName(name) {
  return COUNTRIES.find((c) => c.name === name)
    || HISTORICAL_FLAGS.find((c) => c.name === name)
    || Object.values(data.flagCustom).find((c) => c.name === name)
    || null;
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
const EXECUTION_LINES = [
  'was marched to the gallows at dawn', 'faced the firing squad of angry football fans', 'was sent off... permanently',
  'got a straight red card from the Supreme Referee', 'was shown the guillotine of VAR', 'lost a penalty shootout against the grim reaper',
];
async function getSayWebhook(channel) {
  const target = channel.isThread?.() ? channel.parent : channel;
  if (!target?.fetchWebhooks) return null;
  const hooks = await target.fetchWebhooks().catch(() => null);
  let hook = hooks?.find((h) => h.owner?.id === client.user.id && h.name === 'Match Desk');
  if (!hook) hook = await target.createWebhook({ name: 'Match Desk' }).catch(() => null);
  return hook ? { hook, threadId: channel.isThread?.() ? channel.id : undefined } : null;
}
const handleInteraction = (interaction) => guildContext.run({ guildId: interaction.guildId || null }, async () => {
  try {
    seedStarPlayers(); // free-agent pool for THIS server (no-op once seeded)
    carryOverLegacyData(interaction.guildId, interaction.user.id);
    if (interaction.isAutocomplete()) {
      const focused = interaction.options.getFocused(true);
      if (interaction.commandName === 'team' && focused.name === 'country') {
        const q = focused.value.toLowerCase();
        await interaction.respond(ALL_TEAMS.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 25).map((c) => ({ name: c.league ? `${c.name} (${c.league})` : c.name, value: c.code })));
        return;
      }
      if (interaction.commandName === 'player' && focused.name === 'name') {
        const q = focused.value.toLowerCase();
        const sub = interaction.options.getSubcommand();
        let pool;
        if (sub === 'sign') pool = Object.values(data.players).filter((p) => !p.ownerId && !p.isNational);
        else pool = getSquadPlayers(interaction.user.id);
        const matches = pool.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 25).map((p) => ({ name: `${p.name} (${p.position}, ${p.rating})`, value: p.name }));
        await interaction.respond(matches);
        return;
      }
      if (focused.name === 'country' && ['flags', 'trade', 'flagsadmin'].includes(interaction.commandName)) {
        const q = focused.value.toLowerCase();
        // /flagsadmin can also force-spawn/give the historical catalog and any custom flags — everyone else only ever deals in real countries.
        const pool = interaction.commandName === 'flagsadmin'
          ? [...COUNTRIES, ...HISTORICAL_FLAGS.map((h) => ({ name: `🏺 ${h.name}` })), ...Object.values(data.flagCustom).map((c) => ({ name: `🎨 ${c.name}` }))]
          : COUNTRIES;
        await interaction.respond(pool.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 25).map((c) => ({ name: c.name, value: c.name.replace('🏺 ', '').replace('🎨 ', '') })));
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

    // Job-system buttons that aren't consumed by a local collector: the
    // hire/reject buttons posted in the applications channel, and the
    // raise/vacation approve/deny buttons sent to a boss by DM (no guild
    // context there, so they're matched by customId prefix, not guild).
    if (interaction.isButton()) {
      const id = interaction.customId;
      if (id.startsWith('ja_hire:') || id.startsWith('ja_reject:')) { await handleJobApplicationReview(interaction); return; }
      if (id.startsWith('ja_raise_yes:') || id.startsWith('ja_raise_no:')) { await handleRaiseDecision(interaction); return; }
      if (id.startsWith('ja_vac_yes:') || id.startsWith('ja_vac_no:')) { await handleVacationDecision(interaction); return; }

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
          '/team set (country OR club), /team profile\n' +
          '/createplayer, /player sign/release/transfer/squad/list\n' +
          '/awards history/race/winners/ceremony (ballon d\'or + more)\n' +
          '/purge start/stop/status (admins: bulk delete messages)\n' +
          '/balance, /daily, /leaderboard (coins/trophies/golden boot/\n' +
          '            ballon d\'or/league table)\n' +
          '/matchsim (full animated friendly), /penalty\n' +
          '/var, /card, /chant\n' +
          '/shop view, /shop buy\n' +
          '/tournament create (format: knockout only / groups→knockout /\n' +
          '            groups only), join, leave, addai (fill with AI)\n' +
          '/tournament creategroups/playgroups/standings/finish\n' +
          '            (groups-only tournaments end here)\n' +
          '/tournament advancegroups/start/bracket/status/end\n' +
          '            (knockout tournaments)\n' +
          '/jobadmin (admins: set up job roles, application questions,\n' +
          '            applications/vacation-log channels)\n' +
          '/job apply/status, /raise request, /vacation request\n' +
          '/boss give-coins/promote/fire (for whoever a job\'s employee\n' +
          '            reports to)\n' +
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
          '/flagsdex about/achievements/rarities (how it works,\n' +
          '            unlockables, and rarity tiers from rarest to most\n' +
          '            common — rarer & shiny & event flags are worth more)\n' +
          '```',
      });
      return;
    }

    if (name === 'team') {
      if (sub === 'set') {
        const code = interaction.options.getString('country');
        const country = ALL_TEAMS.find((c) => c.code === code);
        if (!country) { await interaction.reply({ content: 'Pick a country or club from the list.', ephemeral: true }); return; }
        if (await isCountryTaken(code, interaction.guild, interaction.user.id)) {
          await interaction.reply({ content: `🚫 **${country.name}** is already taken by another player in this server. Pick a different one.`, ephemeral: true });
          return;
        }
        const existing = data.teams[interaction.user.id] || { wins: 0, draws: 0, losses: 0, trophies: 0, squad: [] };
        const isCountryChange = existing.code && existing.code !== country.code;

        // Switching nations removes the old national-squad players entirely —
        // they never enter free agency (they just get regenerated fresh for
        // whoever picks that country next).
        if (isCountryChange && existing.squad?.length) {
          for (const playerId of existing.squad) {
            delete data.players[playerId];
          }
          existing.squad = [];
        }

        data.teams[interaction.user.id] = { ...existing, code: country.code, name: country.name };
        const team = data.teams[interaction.user.id];

        let squadNote = '';
        if (!team.squad || team.squad.length === 0) {
          team.squad = [];
          const roster = getDefaultSquad(country.code);
          for (const p of roster) {
            const id = makePlayerId(p.name);
            data.players[id] = { id, name: p.name, position: p.position, rating: p.rating, ownerId: interaction.user.id, isNational: true };
            team.squad.push(id);
          }
          squadNote = DEFAULT_SQUADS[country.code]
            ? `\nYour squad has been auto-filled with ${country.name}'s starting XI!`
            : `\nYour squad has been auto-filled with a generated 11 (no verified real roster on file for ${country.name} — you can /player release and sign real ones instead).`;
        } else if (isCountryChange) {
          squadNote = "\nYour previous squad was released — sign a fresh one with /player sign.";
        }
        saveData(data);
        await interaction.reply({ content: `✅ You now represent **${country.name}**!${squadNote}`, embeds: [new EmbedBuilder().setThumbnail(getTeamThumbnail(country)).setColor(0x2ecc71)] });
        return;
      }
      if (sub === 'profile') {
        const target = interaction.options.getUser('user') || interaction.user;
        const team = getTeam(target.id);
        if (!team) { await interaction.reply(`${target.username} hasn't picked a team yet — use /team set.`); return; }
        const embed = new EmbedBuilder().setTitle(`${team.name} — ${target.username}`).setThumbnail(getTeamThumbnail(team))
          .addFields(
            { name: 'Wins', value: `${team.wins}`, inline: true }, { name: 'Draws', value: `${team.draws || 0}`, inline: true }, { name: 'Losses', value: `${team.losses}`, inline: true },
            { name: '🏆 Trophies', value: `${team.trophies}`, inline: true }, { name: '💰 Coins', value: `${getCoins(target.id).toLocaleString()}`, inline: true },
            { name: 'Squad Size', value: `${(team.squad || []).length}/${SQUAD_CAP}`, inline: true },
          ).setColor(0x3498db);
        await interaction.reply({ embeds: [embed] });
        return;
      }
    }

    if (name === 'createplayer') {
      if (!interaction.member.permissions.has(PermissionsBitField.Flags.Administrator)) {
        await interaction.reply({ content: 'Admin only.', ephemeral: true });
        return;
      }
      const pName = interaction.options.getString('name');
      const position = interaction.options.getString('position');
      const rating = interaction.options.getInteger('rating') || (60 + Math.floor(Math.random() * 31));
      const id = makePlayerId(pName);
      data.players[id] = { id, name: pName, position, rating, ownerId: null };
      saveData(data);
      await interaction.reply(`✅ Created **${pName}** (${position}, rating ${rating}) — now a free agent. Sign them with \`/player sign\`.`);
      return;
    }

    if (name === 'player') {
      if (sub === 'sign') {
        const pName = interaction.options.getString('name');
        const player = Object.values(data.players).find((p) => p.name.toLowerCase() === pName.toLowerCase() && !p.ownerId && !p.isNational);
        if (!player) { await interaction.reply({ content: 'No free-agent player with that name.', ephemeral: true }); return; }
        const team = getTeam(interaction.user.id);
        if (!team) { await interaction.reply({ content: 'Set a team first with /team set.', ephemeral: true }); return; }
        team.squad = team.squad || [];
        if (team.squad.length >= SQUAD_CAP) { await interaction.reply({ content: `Your squad is full (${SQUAD_CAP}/${SQUAD_CAP}). Release someone first.`, ephemeral: true }); return; }
        if (player.cost) {
          if (getCoins(interaction.user.id) < player.cost) {
            await interaction.reply({ content: `💸 **${player.name}** costs ${player.cost.toLocaleString()} coins (you have ${getCoins(interaction.user.id).toLocaleString()}).`, ephemeral: true });
            return;
          }
          addCoins(interaction.user.id, -player.cost);
        }
        player.ownerId = interaction.user.id;
        team.squad.push(player.id);
        saveData(data);
        await interaction.reply(`✅ Signed **${player.name}**${player.cost ? ` for ${player.cost.toLocaleString()} coins` : ''}! Squad: ${team.squad.length}/${SQUAD_CAP}.`);
        return;
      }
      if (sub === 'release') {
        const pName = interaction.options.getString('name');
        const team = getTeam(interaction.user.id);
        const player = team?.squad?.map((id) => data.players[id]).find((p) => p?.name.toLowerCase() === pName.toLowerCase());
        if (!player) { await interaction.reply({ content: "That player isn't in your squad.", ephemeral: true }); return; }
        team.squad = team.squad.filter((id) => id !== player.id);
        if (player.isNational) {
          delete data.players[player.id]; // national-squad players never enter free agency
        } else {
          player.ownerId = null;
        }
        saveData(data);
        await interaction.reply(`✅ Released **${player.name}**${player.isNational ? '.' : ' back to free agency.'}`);
        return;
      }
      if (sub === 'transfer') {
        const pName = interaction.options.getString('name');
        const target = interaction.options.getUser('to');
        if (target.id === interaction.user.id) { await interaction.reply({ content: "You can't transfer a player to yourself.", ephemeral: true }); return; }
        const team = getTeam(interaction.user.id);
        const player = team?.squad?.map((id) => data.players[id]).find((p) => p?.name.toLowerCase() === pName.toLowerCase());
        if (!player) { await interaction.reply({ content: "That player isn't in your squad.", ephemeral: true }); return; }
        if (player.isNational) { await interaction.reply({ content: "National-squad players can't be transferred — release them instead and the next person to pick that country gets a fresh one.", ephemeral: true }); return; }
        const targetTeam = getTeam(target.id);
        if (!targetTeam) { await interaction.reply({ content: `${target.username} needs a team first (/team set) before they can receive a player.`, ephemeral: true }); return; }
        targetTeam.squad = targetTeam.squad || [];
        if (targetTeam.squad.length >= SQUAD_CAP) { await interaction.reply({ content: `${target.username}'s squad is already full (${SQUAD_CAP}/${SQUAD_CAP}).`, ephemeral: true }); return; }
        team.squad = team.squad.filter((id) => id !== player.id);
        player.ownerId = target.id;
        targetTeam.squad.push(player.id);
        saveData(data);
        await interaction.reply(`✅ **${player.name}** has been transferred from **${team.name}** to **${targetTeam.name}** (${target.username})!`);
        return;
      }
      if (sub === 'squad') {
        const target = interaction.options.getUser('user') || interaction.user;
        const players = getSquadPlayers(target.id);
        if (players.length === 0) { await interaction.reply(`${target.username} has no squad players yet.`); return; }
        const lines = players.map((p) => `${p.position} — ${p.name} (${p.rating})`);
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle(`${getTeam(target.id)?.name || target.username}'s Squad`).setDescription(lines.join('\n')).setColor(0x3498db)] });
        return;
      }
      if (sub === 'list') {
        const freeAgents = Object.values(data.players).filter((p) => !p.ownerId && !p.isNational);
        if (freeAgents.length === 0) { await interaction.reply('No free agents right now — create one with /createplayer.'); return; }
        const lines = freeAgents.slice(0, 40).map((p) => `${p.position} — ${p.name} (${p.rating})${p.cost ? ` — 💰 ${p.cost.toLocaleString()} coins` : ' — free'}`);
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle('🆓 Transfer Market').setDescription(lines.join('\n')).setColor(0x95a5a6)] });
        return;
      }
    }

    if (name === 'balance') { await interaction.reply(`💰 You have **${getCoins(interaction.user.id).toLocaleString()} coins**.`); return; }
    if (name === 'daily') {
      const last = data.lastDaily[interaction.user.id] || 0;
      if (Date.now() - last < 24 * 60 * 60 * 1000) {
        const hrs = Math.ceil((24 * 60 * 60 * 1000 - (Date.now() - last)) / (60 * 60 * 1000));
        await interaction.reply({ content: `⏳ Already claimed. Try again in ~${hrs}h.`, ephemeral: true });
        return;
      }
      const boosts = getBoosts(interaction.user.id);
      let amount = DAILY_AMOUNT;
      if (boosts.doubleDaily) { amount *= 2; delete boosts.doubleDaily; }
      data.lastDaily[interaction.user.id] = Date.now();
      addCoins(interaction.user.id, amount);
      saveData(data);
      await interaction.reply(`💰 Claimed **${amount.toLocaleString()} coins**! Balance: ${getCoins(interaction.user.id).toLocaleString()}.`);
      return;
    }
    if (name === 'commentary' || name === 'execute') {
      if (!OWNER_IDS.has(interaction.user.id)) { await interaction.reply({ content: '🟥 Only match officials can use this.', ephemeral: true }); return; }
    }
    if (name === 'commentary') {
      const botCommand = interaction.options.getString('graphic');
      if (botCommand) {
        // Run the bot's own command AS THE BOT: the result is posted as a normal
        // bot message (no "<owner> used /command" header — Discord always labels
        // real slash-command replies with whoever invoked them and that can't be
        // changed, so the bot posts the output itself with its own "used" line).
        const text = interaction.options.getString('detail');
        const target = interaction.options.getUser('player');
        const optMap = {
          card: { user: target, reason: text },
          var: {},
          leaderboard: { type: text || 'worldranking' },
          awards: { sub: text || 'race' },
        }[botCommand] || {};
        if (botCommand === 'card' && !target) { await interaction.reply({ content: 'Pick a `target` for the card.', ephemeral: true }); return; }
        const channel = interaction.channel;
        const botName = client.user.displayName || client.user.username;
        const prefix = `-# 🤖 **${botName}** used \`/${botCommand}${botCommand === 'awards' ? ' ' + optMap.sub : ''}\``;
        const post = async (payload) => {
          if (typeof payload === 'string') payload = { content: payload };
          if (payload.ephemeral) { await interaction.followUp({ content: payload.content || 'That command can\'t run right now.', ephemeral: true }).catch(() => {}); return; }
          const { ephemeral, ...rest } = payload;
          return channel.send({ ...rest, content: rest.content ? `${prefix}\n${rest.content}` : prefix });
        };
        const fake = Object.create(interaction);
        Object.defineProperties(fake, {
          commandName: { value: botCommand }, user: { value: client.user }, replied: { value: false }, deferred: { value: false },
          options: { value: {
            getString: (k) => optMap[k] ?? null, getUser: (k) => optMap[k] ?? null, getInteger: () => null, getBoolean: () => null,
            getSubcommand: () => optMap.sub ?? null, getSubcommandGroup: () => null,
          } },
          reply: { value: post }, followUp: { value: post }, editReply: { value: post }, deferReply: { value: async () => {} },
        });
        await interaction.deferReply({ ephemeral: true });
        await handleInteraction(fake);
        await interaction.editReply(`✅ Ran /${botCommand} as the bot.`).catch(() => {});
        return;
      }
      const message = (interaction.options.getString('line') || '').slice(0, 2000);
      if (!message) { await interaction.reply({ content: 'Give me a `message` to say, or pick a `command` to run.', ephemeral: true }); return; }
      let asUser = interaction.options.getUser('pundit');
      const asUserId = (interaction.options.getString('guest_pundit') || '').replace(/\D/g, '');
      await interaction.deferReply({ ephemeral: true });
      if (!asUser && interaction.options.getString('guest_pundit')) {
        // Look the account up by ID — works for anyone on Discord, in this server or not.
        asUser = asUserId ? await client.users.fetch(asUserId).catch(() => null) : null;
        if (!asUser) { await interaction.editReply('❌ I couldn\'t find a Discord user with that ID.'); return; }
      }
      try {
        if (asUser) {
          const member = await interaction.guild?.members.fetch(asUser.id).catch(() => null);
          const wh = await getSayWebhook(interaction.channel);
          if (!wh) { await interaction.editReply('❌ I need the **Manage Webhooks** permission in this channel to speak as someone.'); return; }
          await wh.hook.send({
            content: message,
            username: (member?.displayName || asUser.displayName || asUser.username).slice(0, 80),
            avatarURL: (member || asUser).displayAvatarURL({ size: 256 }),
            allowedMentions: { parse: [] },
            threadId: wh.threadId,
          });
        } else {
          await interaction.channel.send({ content: message, allowedMentions: { parse: [] } });
        }
        await interaction.editReply('✅ Sent.');
      } catch (err) {
        console.error('/commentary failed:', err);
        await interaction.editReply('❌ Couldn\'t send that (check my permissions in this channel).');
      }
      return;
    }
    if (name === 'execute') {
      const target = interaction.options.getUser('user');
      const reason = interaction.options.getString('reason') || 'Crimes against football';
      const minutes = Math.max(0, Math.min(40320, interaction.options.getInteger('timeout_minutes') || 0));
      let note = '';
      if (minutes > 0) {
        const member = await interaction.guild?.members.fetch(target.id).catch(() => null);
        const ok = member ? await member.timeout(minutes * 60 * 1000, `Executed by owner: ${reason}`).then(() => true).catch(() => false) : false;
        note = ok ? `\n⏳ Timed out for **${minutes}** minute(s).` : '\n⚠️ Couldn\'t apply the timeout (they may outrank me, or I lack the Timeout permission).';
      }
      const line = EXECUTION_LINES[Math.floor(Math.random() * EXECUTION_LINES.length)];
      await interaction.reply({
        embeds: [new EmbedBuilder().setTitle('⚰️ EXECUTED').setColor(0x992d22)
          .setDescription(`**${target.displayName || target.username}** ${line}.\n**Charge:** ${reason}${note}`)],
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (name === 'purge') {
      const sub = interaction.options.getSubcommand();
      const channel = interaction.channel;
      if (!interaction.guild || !channel?.messages) { await interaction.reply({ content: 'Use this in a server channel.', ephemeral: true }); return; }
      if (!PURGE_USER_IDS.has(interaction.user.id)) { await interaction.reply({ content: '🟥 Only match officials can use this.', ephemeral: true }); return; }
      const existing = purgeJobs.get(channel.id);
      if (sub === 'stop') {
        if (!existing) { await interaction.reply({ content: 'No purge is running in this channel.', ephemeral: true }); return; }
        existing.cancel = true;
        await interaction.reply({ content: '🛑 Stopping the purge after the current batch…', ephemeral: true });
        return;
      }
      if (sub === 'status') {
        await interaction.reply({ content: existing ? `🧹 Purge running: deleted **${existing.deleted.toLocaleString()}** / ${existing.amount.toLocaleString()} (scanned ${existing.scanned.toLocaleString()}).` : 'No purge is running in this channel.', ephemeral: true });
        return;
      }
      // start
      if (existing) { await interaction.reply({ content: 'A purge is already running here — use `/purge status` or `/purge stop`.', ephemeral: true }); return; }
      const needed = ['ManageMessages', 'ReadMessageHistory', 'ViewChannel'];
      if (interaction.appPermissions && !interaction.appPermissions.has(needed.map((n) => PermissionsBitField.Flags[n]))) {
        await interaction.reply({ content: '❌ I need **Manage Messages**, **Read Message History** and **View Channel** in this channel first.', ephemeral: true });
        return;
      }
      const amount = interaction.options.getInteger('amount');
      const olderDays = interaction.options.getInteger('older_than_days') || 0;
      const newerDays = interaction.options.getInteger('newer_than_days') || 0;
      if (newerDays && olderDays >= newerDays) { await interaction.reply({ content: '❌ `older_than_days` must be smaller than `newer_than_days` (e.g. older 30, newer 1825 = between 1 month and 5 years old).', ephemeral: true }); return; }
      const fromUser = interaction.options.getUser('from_user');
      const newestFirst = interaction.options.getString('order') === 'newest';
      const estHours = (amount / 1.5 / 3600).toFixed(1);
      const summary = `Delete up to **${amount.toLocaleString()}** messages in <#${channel.id}>` +
        `${olderDays || newerDays ? `, only those ${olderDays ? `at least **${olderDays}** day(s) old (~${(olderDays / 365).toFixed(1)} yrs)` : ''}${olderDays && newerDays ? ' and ' : ''}${newerDays ? `at most **${newerDays}** day(s) old (~${(newerDays / 365).toFixed(1)} yrs)` : ''}` : ', of **any age** (newer and older than 5 years alike)'}` +
        `${fromUser ? `, only from **${fromUser.username}**` : ''}, ${newestFirst ? 'newest' : 'oldest'} first. Pinned messages are skipped.\n` +
        `⏱️ Discord limits how fast messages can be deleted — roughly **${estHours}+ hours** for this many. **This cannot be undone.**`;
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('purge_yes').setLabel('Yes, delete').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('purge_no').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      );
      const reply = await interaction.reply({ content: summary, components: [row], ephemeral: true, fetchReply: true });
      let click;
      try { click = await reply.awaitMessageComponent({ filter: (i) => i.user.id === interaction.user.id, time: 60000 }); }
      catch { await interaction.editReply({ content: 'Timed out — nothing was deleted.', components: [] }).catch(() => {}); return; }
      if (click.customId !== 'purge_yes') { await click.update({ content: 'Cancelled — nothing was deleted.', components: [] }); return; }
      await click.update({ content: '🧹 Started. Only you can see progress here (and the result — by DM if it takes over ~15 min). Stop any time with `/purge stop`.', components: [] });
      const job = { amount, olderCutoffMs: Date.now() - olderDays * 86400000, newerCutoffMs: newerDays ? Date.now() - newerDays * 86400000 : 0, userId: fromUser?.id || null, newestFirst, deleted: 0, scanned: 0, skipped: 0, cancel: false, skipIds: new Set(), interaction };
      purgeJobs.set(channel.id, job);
      runPurge(channel, job); // runs in the background
      return;
    }
    if (name === 'sin-bin') {
      if (!SIN_BIN_USER_IDS.has(interaction.user.id)) { await interaction.reply({ content: '🟥 Only match officials can use this.', ephemeral: true }); return; }
      const sub2 = interaction.options.getSubcommand();
      const guild = interaction.guild;
      const store = (data.guilds[guild.id] ??= newGuildStore());

      if (sub2 === 'status') {
        const ids = Object.keys(store.detentions || {});
        if (!ids.length) { await interaction.reply({ content: 'No one is currently in the sin bin here.', ephemeral: true }); return; }
        const lines = ids.map((uid) => {
          const r = store.detentions[uid];
          const mins = Math.max(0, Math.round((r.endsAt - Date.now()) / 60000));
          return `<@${uid}> — ${mins} min left${r.reason ? ` — _${r.reason}_` : ''}`;
        });
        await interaction.reply({ content: lines.join('\n'), ephemeral: true, allowedMentions: { parse: [] } });
        return;
      }

      if (sub2 === 'end') {
        const target = interaction.options.getUser('player');
        const released = await releaseFromDetention(guild, target.id, `Brought back early by ${interaction.user.tag}`);
        await interaction.reply({ content: released ? `✅ **${target.username}** is back on and has their roles back.` : `**${target.username}** isn't currently in the sin bin.`, ephemeral: true, allowedMentions: { parse: [] } });
        return;
      }

      // start
      const target = interaction.options.getUser('player');
      const minutes = interaction.options.getInteger('minutes');
      const reason = interaction.options.getString('reason') || 'No reason given';
      if (!interaction.appPermissions?.has(PermissionsBitField.Flags.ManageRoles)) {
        await interaction.reply({ content: '❌ I need the **Manage Roles** permission here, with my role above the roles I need to remove.', ephemeral: true });
        return;
      }
      let member;
      try { member = await guild.members.fetch(target.id); }
      catch { await interaction.reply({ content: `**${target.username}** isn't in this server.`, ephemeral: true }); return; }
      if (store.detentions?.[target.id]) { await interaction.reply({ content: `**${target.username}** is already in the sin bin — use \`/sin-bin end\` first to reset it.`, ephemeral: true }); return; }
      await interaction.deferReply({ ephemeral: true });
      const detentionChannel = await getOrCreateDetentionChannel(guild);
      const role = await getOrCreateDetentionRole(guild, detentionChannel);
      if (role.position >= guild.members.me.roles.highest.position) {
        await interaction.editReply({ content: `❌ My top role needs to be above the **${DETENTION_ROLE_NAME}** role in Server Settings → Roles for this to work.` });
        return;
      }
      const originalRoleIds = member.roles.cache.filter((r) => !r.managed && r.editable && r.id !== guild.id).map((r) => r.id);
      const kept = member.roles.cache.filter((r) => r.managed || !r.editable).map((r) => r.id);
      try {
        await member.roles.set([...new Set([...kept, role.id])], `Sin bin (${minutes}m): ${reason}`);
      } catch (err) {
        await interaction.editReply({ content: `❌ Couldn't change their roles (${err.message || err}) — they may outrank me.` });
        return;
      }
      store.detentions ??= {};
      store.detentions[target.id] = { originalRoleIds, endsAt: Date.now() + minutes * 60000, reason, mins: minutes, moderatorId: interaction.user.id, startedAt: Date.now() };
      saveData(data);
      await interaction.editReply({ content: `✅ **${target.username}** has been sent to <#${detentionChannel.id}> for **${minutes} minutes**. Reason: _${reason}_.` });
      return;
    }

    if (name === 'jobadmin') {
      if (!interaction.member.permissions.has(PermissionsBitField.Flags.Administrator)) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
      const guild = interaction.guild;
      // Resolved directly (not the ALS accessors) because this panel's
      // collector keeps running after this command handler returns — see
      // the note above jobadminJobsPayload().
      const store = (data.guilds[guild.id] ??= newGuildStore());
      const reply = await interaction.reply({ ...jobadminMainPayload(), ephemeral: true, fetchReply: true });
      const collector = reply.createMessageComponentCollector({ filter: (i) => i.user.id === interaction.user.id, time: 10 * 60 * 1000 });
      let pendingQuestion = null;

      collector.on('collect', async (i) => {
        try {
          if (i.customId === 'ja_nav') {
            const v = i.values[0];
            if (v === 'jobs') { await i.update(jobadminJobsPayload(store)); return; }
            if (v === 'questions') { await i.update(jobadminQuestionsPayload(store)); return; }
            if (v === 'appchannel') {
              const row = new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder().setCustomId('ja_appchannel_pick').setPlaceholder('Pick a channel').setChannelTypes(ChannelType.GuildText));
              await i.update({ content: 'Pick the channel where job applications get posted:', embeds: [], components: [row, jobadminBackRow()] });
              return;
            }
            if (v === 'vacchannel') {
              const row = new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder().setCustomId('ja_vacchannel_pick').setPlaceholder('Pick a channel').setChannelTypes(ChannelType.GuildText));
              await i.update({ content: 'Pick the channel where approved vacations get logged:', embeds: [], components: [row, jobadminBackRow()] });
              return;
            }
            return;
          }
          if (i.customId === 'ja_back') { await i.update(jobadminMainPayload()); return; }

          if (i.customId === 'ja_appchannel_pick') {
            store.jobApplicationsChannelId = i.values[0];
            saveData(data);
            await i.update({ content: `✅ Applications channel set to <#${i.values[0]}>.`, embeds: [], components: [jobadminBackRow()] });
            return;
          }
          if (i.customId === 'ja_vacchannel_pick') {
            store.vacationLogChannelId = i.values[0];
            saveData(data);
            await i.update({ content: `✅ Vacation log channel set to <#${i.values[0]}>.`, embeds: [], components: [jobadminBackRow()] });
            return;
          }

          if (i.customId === 'ja_jobs_add') {
            const row = new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder().setCustomId('ja_jobs_addrole').setPlaceholder('Pick a role to make into a job'));
            await i.update({ content: 'Pick the role:', embeds: [], components: [row, jobadminBackRow()] });
            return;
          }
          if (i.customId === 'ja_jobs_addrole') {
            const roleId = i.values[0];
            const role = guild.roles.cache.get(roleId);
            const modal = new ModalBuilder().setCustomId('ja_jobpay_modal').setTitle('Job pay (optional)')
              .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('pay').setLabel('Coins (optional, blank = 0)').setStyle(TextInputStyle.Short).setRequired(false)));
            await i.showModal(modal);
            let submitted;
            try { submitted = await i.awaitModalSubmit({ filter: (m) => m.user.id === interaction.user.id, time: 120000 }); }
            catch { return; }
            const pay = parseInt((submitted.fields.getTextInputValue('pay') || '').replace(/[^0-9]/g, ''), 10) || 0;
            store.jobs[roleId] = { name: role?.name || 'Unknown role', pay };
            saveData(data);
            await submitted.update(jobadminJobsPayload(store));
            return;
          }
          if (i.customId === 'ja_jobs_remove') {
            const entries = Object.entries(store.jobs);
            if (!entries.length) { await i.update(jobadminJobsPayload(store)); return; }
            const select = new StringSelectMenuBuilder().setCustomId('ja_jobs_removepick').setPlaceholder('Pick a job role to remove')
              .addOptions(entries.slice(0, 25).map(([rid, j]) => ({ label: j.name.slice(0, 100), value: rid })));
            await i.update({ content: 'Pick a job role to remove (this does not remove the Discord role itself):', embeds: [], components: [new ActionRowBuilder().addComponents(select), jobadminBackRow()] });
            return;
          }
          if (i.customId === 'ja_jobs_removepick') {
            delete store.jobs[i.values[0]];
            saveData(data);
            await i.update(jobadminJobsPayload(store));
            return;
          }

          if (i.customId === 'ja_questions_add') {
            const modal = new ModalBuilder().setCustomId('ja_q_label_modal').setTitle('New application question')
              .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('label').setLabel('The question').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(300)));
            await i.showModal(modal);
            let submitted;
            try { submitted = await i.awaitModalSubmit({ filter: (m) => m.user.id === interaction.user.id, time: 120000 }); }
            catch { return; }
            pendingQuestion = { label: submitted.fields.getTextInputValue('label') };
            const select = new StringSelectMenuBuilder().setCustomId('ja_q_type_pick').setPlaceholder('Pick an answer type').addOptions(
              { label: 'Paragraph (free text)', value: 'paragraph' },
              { label: 'Multiple choice (dropdown)', value: 'choice' },
              { label: 'One-click (buttons)', value: 'button' },
            );
            await submitted.update({ content: `Question: "${pendingQuestion.label}"\nPick an answer type:`, embeds: [], components: [new ActionRowBuilder().addComponents(select), jobadminBackRow()] });
            return;
          }
          if (i.customId === 'ja_q_type_pick') {
            if (!pendingQuestion) { await i.update(jobadminQuestionsPayload(store)); return; }
            const type = i.values[0];
            if (type === 'paragraph') {
              store.jobQuestions.push({ id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, label: pendingQuestion.label, type });
              saveData(data);
              pendingQuestion = null;
              await i.update(jobadminQuestionsPayload(store));
              return;
            }
            pendingQuestion.type = type;
            const modal = new ModalBuilder().setCustomId('ja_q_options_modal').setTitle('Answer options')
              .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('options').setLabel('One option per line (up to 20)').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000)));
            await i.showModal(modal);
            let submitted;
            try { submitted = await i.awaitModalSubmit({ filter: (m) => m.user.id === interaction.user.id, time: 120000 }); }
            catch { return; }
            const options = submitted.fields.getTextInputValue('options').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 20);
            if (!options.length) { await submitted.update({ content: '❌ No valid options — question not saved.', embeds: [], components: [jobadminBackRow()] }); pendingQuestion = null; return; }
            store.jobQuestions.push({ id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, label: pendingQuestion.label, type: pendingQuestion.type, options });
            saveData(data);
            pendingQuestion = null;
            await submitted.update(jobadminQuestionsPayload(store));
            return;
          }
          if (i.customId === 'ja_questions_remove') {
            const qs = store.jobQuestions;
            if (!qs.length) { await i.update(jobadminQuestionsPayload(store)); return; }
            const select = new StringSelectMenuBuilder().setCustomId('ja_q_removepick').setPlaceholder('Pick a question to remove')
              .addOptions(qs.slice(0, 25).map((q) => ({ label: q.label.slice(0, 100), value: q.id })));
            await i.update({ content: 'Pick a question to remove:', embeds: [], components: [new ActionRowBuilder().addComponents(select), jobadminBackRow()] });
            return;
          }
          if (i.customId === 'ja_q_removepick') {
            store.jobQuestions = store.jobQuestions.filter((q) => q.id !== i.values[0]);
            saveData(data);
            await i.update(jobadminQuestionsPayload(store));
            return;
          }
        } catch (err) {
          console.error('jobadmin panel error:', err);
          await i.reply({ content: '❌ Something went wrong.', ephemeral: true }).catch(() => {});
        }
      });
      collector.on('end', async () => { await interaction.editReply({ components: [] }).catch(() => {}); });
      return;
    }

    if (name === 'job') {
      const sub2 = interaction.options.getSubcommand();
      const guild = interaction.guild;
      if (sub2 === 'status') {
        const emp = data.employees[interaction.user.id];
        if (!emp) { await interaction.reply({ content: "You don't have a job here yet — use `/job apply`.", ephemeral: true }); return; }
        const roleName = guild.roles.cache.get(emp.roleId)?.name || 'Unknown role';
        await interaction.reply({ content: `You're employed as **${roleName}**, reporting to <@${emp.bossId}>.`, ephemeral: true, allowedMentions: { parse: [] } });
        return;
      }
      // apply
      if (data.employees[interaction.user.id]) { await interaction.reply({ content: 'You already have a job here.', ephemeral: true }); return; }
      if (!data.jobQuestions.length) { await interaction.reply({ content: 'There is no job application set up on this server yet.', ephemeral: true }); return; }
      if (!data.jobApplicationsChannelId || !guild.channels.cache.has(data.jobApplicationsChannelId)) {
        await interaction.reply({ content: "Job applications aren't set up on this server yet — ask an admin to run `/jobadmin`.", ephemeral: true });
        return;
      }
      const questions = data.jobQuestions;
      const answers = [];
      const current = await interaction.reply({ content: questionPrompt(questions[0], 0, questions.length), components: questionComponents(questions[0]), ephemeral: true, fetchReply: true });
      for (let qi = 0; qi < questions.length; qi++) {
        const q = questions[qi];
        let answerText;
        let advance;
        if (q.type === 'paragraph') {
          let btnClick;
          try { btnClick = await current.awaitMessageComponent({ filter: (i) => i.user.id === interaction.user.id, time: 300000 }); }
          catch { await interaction.editReply({ content: 'Application timed out.', components: [] }).catch(() => {}); return; }
          const modal = new ModalBuilder().setCustomId('ja_apply_answer').setTitle(q.label.slice(0, 45) || 'Answer')
            .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('answer').setLabel('Your answer').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000)));
          await btnClick.showModal(modal);
          let modalSubmit;
          try { modalSubmit = await btnClick.awaitModalSubmit({ filter: (m) => m.user.id === interaction.user.id, time: 300000 }); }
          catch { await interaction.editReply({ content: 'Application timed out.', components: [] }).catch(() => {}); return; }
          answerText = modalSubmit.fields.getTextInputValue('answer');
          advance = modalSubmit;
        } else {
          let click;
          try { click = await current.awaitMessageComponent({ filter: (i) => i.user.id === interaction.user.id, time: 300000 }); }
          catch { await interaction.editReply({ content: 'Application timed out.', components: [] }).catch(() => {}); return; }
          const idx = q.type === 'choice' ? parseInt(click.values[0], 10) : parseInt(click.customId.split(':')[1], 10);
          answerText = q.options[idx];
          advance = click;
        }
        answers.push({ q: q.label, a: answerText || '—' });
        if (qi + 1 < questions.length) await advance.update({ content: questionPrompt(questions[qi + 1], qi + 1, questions.length), components: questionComponents(questions[qi + 1]) });
        else await advance.update({ content: '✅ Submitting your application…', components: [] });
      }
      const channel = guild.channels.cache.get(data.jobApplicationsChannelId);
      const embed = new EmbedBuilder().setTitle(`📋 Job Application — ${interaction.user.username}`).setColor(0x3498db)
        .addFields(answers.map((a) => ({ name: a.q.slice(0, 256), value: a.a.slice(0, 1024) })))
        .setFooter({ text: `User ID: ${interaction.user.id}` });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`ja_hire:${interaction.user.id}`).setLabel('Hire').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`ja_reject:${interaction.user.id}`).setLabel('Reject').setStyle(ButtonStyle.Danger),
      );
      await channel.send({ embeds: [embed], components: [row] }).catch(() => {});
      await interaction.editReply({ content: '✅ Your application has been submitted!', components: [] }).catch(() => {});
      return;
    }

    if (name === 'boss') {
      const sub2 = interaction.options.getSubcommand();
      const target = interaction.options.getUser('employee');
      const guild = interaction.guild;
      const emp = data.employees[target.id];
      const isAdmin = interaction.member.permissions.has(PermissionsBitField.Flags.Administrator);
      if (!emp || (emp.bossId !== interaction.user.id && !isAdmin)) {
        await interaction.reply({ content: `**${target.username}** doesn't report to you.`, ephemeral: true });
        return;
      }
      if (sub2 === 'give-coins') {
        const amount = interaction.options.getInteger('amount');
        addCoins(target.id, amount);
        saveData(data);
        await interaction.reply({ content: `✅ Gave **${target.username}** ${amount.toLocaleString()} coins.`, allowedMentions: { parse: [] } });
        const member = await guild.members.fetch(target.id).catch(() => null);
        if (member) await member.send(`💰 You were given **${amount.toLocaleString()}** coins by your boss in **${guild.name}**.`).catch(() => {});
        return;
      }
      if (sub2 === 'promote') {
        const role = interaction.options.getRole('role');
        if (!data.jobs[role.id]) { await interaction.reply({ content: `**${role.name}** isn't a configured job role — add it first with \`/jobadmin\`.`, ephemeral: true }); return; }
        const member = await guild.members.fetch(target.id).catch(() => null);
        if (!member) { await interaction.reply({ content: `**${target.username}** isn't in this server.`, ephemeral: true }); return; }
        const oldJobRoleIds = Object.keys(data.jobs).filter((rid) => member.roles.cache.has(rid));
        try {
          if (oldJobRoleIds.length) await member.roles.remove(oldJobRoleIds, 'Promoted — old job role(s) replaced');
          await member.roles.add(role.id, 'Promoted via /boss promote');
        } catch (err) { await interaction.reply({ content: `❌ Couldn't change their roles (${err.message || err}).`, ephemeral: true }); return; }
        data.employees[target.id] = { ...emp, roleId: role.id };
        saveData(data);
        await interaction.reply({ content: `✅ **${target.username}** is now **${role.name}**.`, allowedMentions: { parse: [] } });
        await member.send(`📈 You were promoted to **${role.name}** in **${guild.name}**!`).catch(() => {});
        return;
      }
      if (sub2 === 'fire') {
        const member = await guild.members.fetch(target.id).catch(() => null);
        if (member && data.jobs[emp.roleId]) await member.roles.remove(emp.roleId, 'Fired via /boss fire').catch(() => {});
        delete data.employees[target.id];
        saveData(data);
        await interaction.reply({ content: `✅ **${target.username}** has been let go.`, allowedMentions: { parse: [] } });
        if (member) await member.send(`You have been let go from your job in **${guild.name}**.`).catch(() => {});
        return;
      }
    }

    if (name === 'raise') {
      const emp = data.employees[interaction.user.id];
      if (!emp) { await interaction.reply({ content: "You don't have a job here — use `/job apply` first.", ephemeral: true }); return; }
      const reason = interaction.options.getString('reason') || 'No reason given';
      const boss = await interaction.guild.members.fetch(emp.bossId).catch(() => null);
      if (!boss) { await interaction.reply({ content: "Your boss isn't reachable right now.", ephemeral: true }); return; }
      const embed = new EmbedBuilder().setTitle('💰 Raise Request').setColor(0xf1c40f)
        .setDescription(`**${interaction.user.username}** is requesting a raise.\n**Reason:** ${reason}`)
        .setFooter({ text: `Employee ID: ${interaction.user.id}` });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`ja_raise_yes:${interaction.guild.id}:${interaction.user.id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`ja_raise_no:${interaction.guild.id}:${interaction.user.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
      );
      const sent = await boss.send({ embeds: [embed], components: [row] }).catch(() => null);
      if (!sent) { await interaction.reply({ content: "Couldn't DM your boss (they may have DMs closed) — ask them directly.", ephemeral: true }); return; }
      await interaction.reply({ content: `✅ Raise request sent to <@${emp.bossId}>.`, ephemeral: true, allowedMentions: { parse: [] } });
      return;
    }

    if (name === 'vacation') {
      const emp = data.employees[interaction.user.id];
      if (!emp) { await interaction.reply({ content: "You don't have a job here — use `/job apply` first.", ephemeral: true }); return; }
      const reason = interaction.options.getString('reason') || 'No reason given';
      const boss = await interaction.guild.members.fetch(emp.bossId).catch(() => null);
      if (!boss) { await interaction.reply({ content: "Your boss isn't reachable right now.", ephemeral: true }); return; }
      const embed = new EmbedBuilder().setTitle('🏖️ Vacation Request').setColor(0x1abc9c)
        .setDescription(`**${interaction.user.username}** is requesting vacation.\n**Reason:** ${reason}`)
        .setFooter({ text: `Employee ID: ${interaction.user.id} | Server: ${interaction.guild.name}` });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`ja_vac_yes:${interaction.guild.id}:${interaction.user.id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`ja_vac_no:${interaction.guild.id}:${interaction.user.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
      );
      const sent = await boss.send({ embeds: [embed], components: [row] }).catch(() => null);
      if (!sent) { await interaction.reply({ content: "Couldn't DM your boss (they may have DMs closed) — ask them directly.", ephemeral: true }); return; }
      await interaction.reply({ content: `✅ Vacation request sent to <@${emp.bossId}>.`, ephemeral: true, allowedMentions: { parse: [] } });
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
        const embed = new EmbedBuilder().setTitle(`${inst.special ? '✨ ' : ''}${inst.name}`).setColor(inst.special ? 0xf1c40f : 0x3498db)
          .setThumbnail(flagImageUrl(inst.code)).addFields(
            { name: 'Rarity', value: `${tier.emoji} ${tier.name} (T${rank}/T${total})`, inline: true },
            { name: 'Worth', value: `${flagValue(inst)}`, inline: true },
            { name: 'Caught', value: `<t:${Math.floor(inst.caughtAt / 1000)}:R>`, inline: true },
            { name: '❤️ HP', value: `${stats.hp}`, inline: true },
            { name: '⚔️ Attack', value: `${stats.atk}`, inline: true },
            { name: 'Favorite', value: inst.favorite ? 'Yes ⭐' : 'No', inline: true },
            { name: 'From event', value: inst.fromEvent ? `📅 ${inst.fromEvent}` : '—', inline: true },
            { name: 'ID', value: `#${inst.id.slice(-5)}`, inline: true },
          );
        await interaction.reply({ embeds: [embed], ephemeral: true });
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
        const label = forced ? `**${forced.name}**${forced.historical ? ' 🏺 (historical)' : ''}${forcedEventTag ? ` 📅 (${forcedEventTag})` : ''}` : 'a random flag';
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
        await interaction.reply({ content: `✅ Gave **${target.username}** ${special ? '✨ ' : ''}**${country.name}**${country.historical ? ' 🏺' : ''}.`, allowedMentions: { parse: [] } });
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
          const embed = new EmbedBuilder().setTitle(`${inst.special ? '✨ ' : ''}${inst.name}`).setColor(inst.special ? 0xf1c40f : 0x3498db)
            .setThumbnail(flagImageUrl(inst.code)).addFields(
              { name: 'Owner', value: `<@${target.id}>`, inline: true },
              { name: 'Rarity', value: `${tier.emoji} ${tier.name} T${rank}/T${total} (worth ${flagValue(inst)})`, inline: true },
              { name: 'Caught', value: `<t:${Math.floor(inst.caughtAt / 1000)}:R>`, inline: true },
              { name: '❤️ HP / ⚔️ Attack', value: `${stats.hp} / ${stats.atk}`, inline: true },
              { name: 'From event', value: inst.fromEvent ? `📅 ${inst.fromEvent}` : '—', inline: true },
              { name: 'ID', value: `#${inst.id.slice(-5)}`, inline: true },
            );
          await interaction.reply({ embeds: [embed], ephemeral: true, allowedMentions: { parse: [] } });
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
        const lines = [`🏺 **Mythic (Historical)** — worth **${HISTORICAL_TIER.value}**. ${HISTORICAL_FLAGS.length} flags, admin-only (never spawn naturally — see \`/flagsadmin spawn\`/\`give\`).`];
        for (const g of groups) {
          if (!g.names.length) continue;
          const shown = g.names.slice(0, 12).join(', ');
          lines.push(`${g.tier.emoji} **${g.tier.name}** — worth **${g.tier.value}**. ${g.names.length} flag(s): ${shown}${g.names.length > 12 ? `, +${g.names.length - 12} more` : ''}`);
        }
        const rankTotal = HISTORICAL_FLAGS.length + COUNTRIES.length;
        const embed = new EmbedBuilder().setTitle('🌍 FlagsDex rarity tiers — rarest to most common').setColor(0x9b59b6)
          .setDescription(`${lines.join('\n\n')}\n\nEvery flag also has its own numbered rank, **T1** (the single rarest) through **T${rankTotal}** (the single most common) — check \`/flags info\` on any of yours to see its exact rank.\n✨ Shiny triples a flag's worth, and catching one during an event doubles it again.\n🔁 Got duplicates? \`/flags redeem\` trades some in for a rarer one.`);
        await interaction.reply({ embeds: [embed] });
        return;
      }
    }

    if (name === 'awards') {
      const sub = interaction.options.getSubcommand();
      const a = ensureAwards();
      if (sub === 'history') {
        const year = interaction.options.getInteger('year');
        if (year) {
          const row = REAL_BALLON_DOR.find((r) => r[0] === year);
          if (!row) { await interaction.reply({ content: `No Ballon d'Or record for ${year} (it started in 1956 and goes up to 2025).`, ephemeral: true }); return; }
          const text = row[1] ? `🥇 **${row[1]}** (${row[2]})` : 'Not awarded — the 2020 ceremony was cancelled.';
          await interaction.reply({ embeds: [new EmbedBuilder().setTitle(`🏅 Ballon d'Or ${year}`).setDescription(text).setColor(0xf1c40f)] });
          return;
        }
        const lines = REAL_BALLON_DOR.map(([y, n, c]) => `**${y}** — ${n ? `${n} (${c})` : 'not awarded'}`);
        const wins = {};
        for (const [, n] of REAL_BALLON_DOR) if (n) wins[n] = (wins[n] || 0) + 1;
        const most = Object.entries(wins).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([n, c]) => `${n} ${c}`).join(' · ');
        const chunks = [];
        for (let i = 0; i < lines.length; i += 13) chunks.push(lines.slice(i, i + 13).join('\n'));
        const embed = new EmbedBuilder().setTitle("🏅 Ballon d'Or — every winner").setColor(0xf1c40f).setFooter({ text: `Most wins: ${most}` });
        chunks.forEach((c, i) => embed.addFields({ name: i === 0 ? '\u200b' : '\u200b', value: c, inline: false }));
        await interaction.reply({ embeds: [embed] });
        return;
      }
      if (sub === 'race') {
        const winners = computeAwardWinners();
        if (!winners.length) { await interaction.reply('No stats yet this season — play some matches first!'); return; }
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle(`🏆 Awards Race — Season ${a.season}`).setDescription(awardLines(winners).join('\n')).setColor(0x3498db)
          .setFooter({ text: 'Final winners are crowned at the end of the year (or by an admin with /awards ceremony).' })] });
        return;
      }
      if (sub === 'winners') {
        const keys = Object.keys(a.history);
        if (!keys.length) { await interaction.reply('No award ceremony has been held yet. See `/awards race` for this season.'); return; }
        const want = interaction.options.getString('season');
        const key = want && a.history[want] ? want : keys[keys.length - 1];
        if (want && !a.history[want]) { await interaction.reply({ content: `No ceremony for "${want}". Held so far: ${keys.join(', ')}.`, ephemeral: true }); return; }
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle(`🏆 Award Winners — ${key}`).setDescription(awardLines(a.history[key]).join('\n')).setColor(0xf1c40f)
          .setFooter({ text: `Ceremonies held: ${keys.join(', ')}` })] });
        return;
      }
      if (sub === 'ceremony') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.Administrator)) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        if (!computeAwardWinners().length) { await interaction.reply({ content: 'No stats yet this season — nothing to award.', ephemeral: true }); return; }
        const { key, winners } = closeAwardsSeason();
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle(`🎉 ${key} Awards Ceremony`).setDescription(awardLines(winners).join('\n')).setColor(0xffd700)
          .setFooter({ text: 'A new season has started — stats reset.' })] });
        return;
      }
    }
    if (name === 'leaderboard') {
      const type = interaction.options.getString('type');
      if (type === 'worldranking') {
        ensureLiveRanking();
        const top100 = getLiveRankedCodesSorted().slice(0, 100);
        const lines = top100.map((code, i) => `**${i + 1}.** ${countryNameForCode(code)}`);
        const saves = data.rankProtectionSaves[getRankOneCode()] || 0;
        const footer = `#1 has survived ${saves}/${TOP_RANK_LOSS_TOLERANCE} near-losses before being knocked off the top.`;
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle('🌍 FIFA World Ranking — Top 100').setDescription(lines.join('\n')).setColor(0x3498db).setFooter({ text: footer })] });
        return;
      }
      if (type === 'goldenboot' || type === 'ballondor') {
        const entries = Object.entries(data.playerGoals)
          .map(([player, goals]) => [player, type === 'ballondor' ? goals * 3 : goals])
          .sort((a, b) => b[1] - a[1]).slice(0, 10);
        if (entries.length === 0) { await interaction.reply('No goals scored yet — get some matches going!'); return; }
        const unit = type === 'ballondor' ? 'pts' : 'goals';
        const lines = entries.map(([player, val], i) => `**${i + 1}.** ${player} — ${val} ${unit}`);
        const title = type === 'ballondor' ? "🥇 Ballon d'Or Race" : '👟 Golden Boot';
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle(title).setDescription(lines.join('\n')).setColor(0xf1c40f)] });
        return;
      }
      if (type === 'record') {
        const table = Object.entries(data.teams)
          .map(([id, t]) => ({ id, name: t.name, wins: t.wins || 0, draws: t.draws || 0, losses: t.losses || 0, pts: (t.wins || 0) * 3 + (t.draws || 0) }))
          .filter((row) => row.wins + row.draws + row.losses > 0)
          .sort((a, b) => b.pts - a.pts || b.wins - a.wins);
        if (table.length === 0) { await interaction.reply('No matches played yet — get some games going!'); return; }
        const lines = table.slice(0, 15).map((row, i) => `**${i + 1}.** ${row.name} — ${row.wins}W ${row.draws}D ${row.losses}L (${row.pts} pts)`);
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle('📋 League Table').setDescription(lines.join('\n')).setColor(0xf1c40f)] });
        return;
      }
      let entries = type === 'coins'
        ? Object.entries(data.coins).sort((a, b) => b[1] - a[1]).slice(0, 10)
        : Object.entries(data.teams).map(([id, t]) => [id, t.trophies]).sort((a, b) => b[1] - a[1]).slice(0, 10);
      if (entries.length === 0) { await interaction.reply('No data yet.'); return; }
      const lines = await Promise.all(entries.map(async ([userId, val], i) => {
        const user = await client.users.fetch(userId).catch(() => null);
        return `**${i + 1}.** ${user ? user.username : 'Unknown'} — ${val} ${type === 'coins' ? 'coins' : 'trophies'}`;
      }));
      await interaction.reply({ embeds: [new EmbedBuilder().setTitle(`🏆 Leaderboard — ${type}`).setDescription(lines.join('\n')).setColor(0xf1c40f)] });
      return;
    }

    if (name === 'matchsim') {
      const opponent = interaction.options.getUser('opponent');
      const myTeam = getTeam(interaction.user.id);
      if (!myTeam) { await interaction.reply({ content: 'Set a team first with /team set.', ephemeral: true }); return; }

      if (!opponent) {
        // No opponent given — play a generated AI team instead.
        const difficulty = interaction.options.getString('difficulty') || 'medium';
        const aiId = await spawnAIOpponent(difficulty, interaction.guild);
        const aiTeam = getTeam(aiId);
        await interaction.reply(`🤖 Kicking off vs **${aiTeam.name}**...`);
        try {
          await playMatch(interaction.channel, interaction.user.id, aiId, `Friendly vs AI (${AI_DIFFICULTIES[difficulty]?.label || 'Medium'})`);
        } finally {
          despawnAIOpponent(aiId);
          saveData(data);
        }
        return;
      }

      if (opponent.id === interaction.user.id) { await interaction.reply({ content: "You can't play yourself.", ephemeral: true }); return; }
      const oppTeam = getTeam(opponent.id);
      if (!oppTeam) { await interaction.reply({ content: 'Both players need a team set (/team set) first.', ephemeral: true }); return; }
      const label = getDerbyName(myTeam.code, oppTeam.code) || 'Friendly Match';
      await interaction.reply(label !== 'Friendly Match' ? `🔥 **${label}** kicking off...` : '⚽ Kicking off...');
      await playMatch(interaction.channel, interaction.user.id, opponent.id, label);
      return;
    }

    if (name === 'teamcreator') {
      if (sub === 'create') {
        const teamName = interaction.options.getString('name').slice(0, 40);
        data.cityTeams[interaction.user.id] = { ...(data.cityTeams[interaction.user.id] || { wins: 0, draws: 0, losses: 0 }), name: teamName };
        saveData(data);
        await interaction.reply(`✅ Your custom team is now **${teamName}**! Use it in \`/citymatch\` — league games only, it can't join \`/tournament\` (that needs a real country from \`/team set\`).`);
        return;
      }
      if (sub === 'profile') {
        const target = interaction.options.getUser('user') || interaction.user;
        const team = getCityTeam(target.id);
        if (!team) { await interaction.reply(`${target.username} hasn't created a custom team yet — use /teamcreator create.`); return; }
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle(team.name).addFields({ name: 'Wins', value: `${team.wins}`, inline: true }, { name: 'Draws', value: `${team.draws || 0}`, inline: true }, { name: 'Losses', value: `${team.losses}`, inline: true }).setColor(0x9b59b6)] });
        return;
      }
    }

    if (name === 'citymatch') {
      const opponent = interaction.options.getUser('opponent');
      if (opponent.id === interaction.user.id) { await interaction.reply({ content: "You can't play yourself.", ephemeral: true }); return; }
      if (!getCityTeam(interaction.user.id) || !getCityTeam(opponent.id)) { await interaction.reply({ content: 'Both players need a custom team first — use /teamcreator create.', ephemeral: true }); return; }
      await interaction.reply('⚽ Kicking off a league game — no coins on the line, just bragging rights!');
      await playMatch(interaction.channel, interaction.user.id, opponent.id, 'League Game', { isCity: true });
      return;
    }

    if (name === 'penalty') {
      let scored = 0; const results = [];
      for (let i = 0; i < 5; i++) { const hit = Math.random() < 0.7; if (hit) scored++; results.push(hit ? '⚽' : '🧤'); }
      const coinsWon = scored * 10;
      addCoins(interaction.user.id, coinsWon);
      saveData(data);
      await interaction.reply({ embeds: [new EmbedBuilder().setTitle('🥅 Penalty Shootout').setDescription(`${results.join(' ')}\n\nScored **${scored}/5**! +${coinsWon} coins.`).setColor(0xf1c40f)] });
      return;
    }
    if (name === 'var') {
      await interaction.reply({ embeds: [new EmbedBuilder().setTitle('📺 VAR Review').setDescription(VAR_OUTCOMES[Math.floor(Math.random() * VAR_OUTCOMES.length)]).setColor(0x95a5a6)] });
      return;
    }
    if (name === 'card') {
      const target = interaction.options.getUser('user');
      const reason = interaction.options.getString('reason');
      const isRed = Math.random() < 0.2;
      const type = isRed ? 'red' : 'yellow';
      const offense = reason || CARD_QUOTES[type][Math.floor(Math.random() * CARD_QUOTES[type].length)];
      await interaction.reply({ embeds: [new EmbedBuilder().setTitle(`${isRed ? '🟥' : '🟨'} ${isRed ? 'Red' : 'Yellow'} Card!`).setDescription(`${target} has been booked for **${offense}**.${isRed ? ' Off you go! 🚶' : ''}`).setColor(isRed ? 0xe74c3c : 0xf1c40f)] });
      return;
    }
    if (name === 'chant') {
      const team = getTeam(interaction.user.id);
      if (!team) { await interaction.reply({ content: 'Set a team first with /team set.', ephemeral: true }); return; }
      await interaction.reply(CHANTS[Math.floor(Math.random() * CHANTS.length)].replace(/{team}/g, team.name));
      return;
    }

    if (name === 'shop') {
      if (sub === 'view') {
        const lines = [
          `**starstriker** — ${SHOP_PRICES.starstriker} coins — +1 guaranteed goal next match`,
          `**ironwall** — ${SHOP_PRICES.ironwall} coins — -1 opponent's goals next match`,
          `**luckycharm** — ${SHOP_PRICES.luckycharm} coins — +1 head-start goal next match`,
          `**doubledaily** — ${SHOP_PRICES.doubledaily} coins — next /daily claim pays double`,
        ];
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle('🛒 Transfer Market').setDescription(lines.join('\n')).setColor(0x1abc9c)] });
        return;
      }
      if (sub === 'buy') {
        const item = interaction.options.getString('item');
        if (getCoins(interaction.user.id) < SHOP_PRICES[item]) { await interaction.reply({ content: `Need ${SHOP_PRICES[item]} coins.`, ephemeral: true }); return; }
        addCoins(interaction.user.id, -SHOP_PRICES[item]);
        const boosts = getBoosts(interaction.user.id);
        if (item === 'starstriker') boosts.starStriker = true;
        if (item === 'ironwall') boosts.ironWall = true;
        if (item === 'luckycharm') boosts.luckyCharm = true;
        if (item === 'doubledaily') boosts.doubleDaily = true;
        saveData(data);
        await interaction.reply(`✅ Purchased **${item}**! Applies automatically next time it's relevant.`);
        return;
      }
    }

    if (name === 'tournament') {
      const isAdmin = interaction.member.permissions.has(PermissionsBitField.Flags.Administrator);
      const guildId = interaction.guild.id;

      if (sub === 'create') {
        if (!isAdmin) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        const existing = getTournament(guildId);
        if (existing && existing.status !== 'completed') { await interaction.reply({ content: 'A tournament is already active in this server. End it first.', ephemeral: true }); return; }
        const type = interaction.options.getString('type');
        const format = interaction.options.getString('format');
        const sizeRaw = interaction.options.getString('size');
        const size = sizeRaw ? parseInt(sizeRaw, 10) : null;
        if (format !== 'groups_only' && !size) {
          await interaction.reply({ content: 'Pick a knockout bracket size — it\'s required unless format is "Group stage only".', ephemeral: true });
          return;
        }
        if (format === 'knockout' && size && ![4, 8, 16, 32].includes(size)) {
          await interaction.reply({ content: `A straight knockout bracket needs 4, 8, 16 or 32 teams — ${size} teams only works with a group stage. Choose "Group stage → knockout" (e.g. 12 groups of 4, then top 2 + 8 best third-placed into the Round of 32).`, ephemeral: true });
          return;
        }
        const prize = interaction.options.getString('prize');
        const customName = interaction.options.getString('name') || 'Custom Cup';
        const prizeRole = interaction.options.getRole('prize_role');
        const tournament = {
          type, name: customName, prize, prizeRoleId: prizeRole?.id || null, size, format,
          status: 'registration', participants: [], groups: null, groupMatches: null, rounds: [], channelId: interaction.channel.id, aiIds: [],
        };
        setTournament(guildId, tournament);
        saveData(data);
        const displayName = tournamentDisplayName(tournament);
        const formatNote = format === 'groups_only'
          ? 'This is a **group stage only** tournament — no knockout bracket. Once groups finish, an admin ends it with `/tournament finish` and the champion is decided by final standings.'
          : format === 'groups_knockout'
            ? (size === 48
              ? `This is a **48-team World Cup style** tournament — up to **48** teams join, then \`/tournament creategroups\` (12 groups of 4), and \`/tournament advancegroups top:2 best_extra:8\` sends 32 teams into the knockout.`
              : `This tournament goes **group stage → knockout** — up to **${size}** teams enter the bracket once groups wrap up.`)
            : `This is a **knockout only** tournament — need exactly **${size}** teams to kick off.`;
        await interaction.reply({
          embeds: [new EmbedBuilder().setTitle(`🏆 ${displayName}`)
            .setDescription(`Registration open!\n${formatNote}\nPrize: ${prize}\nJoin with \`/tournament join\` (set a team with \`/team set\` first).`)
            .setColor(0x3498db)],
        });
        return;
      }
      if (sub === 'join') {
        const t = getTournament(guildId);
        if (!t || t.status !== 'registration') { await interaction.reply({ content: 'No tournament open for registration.', ephemeral: true }); return; }
        if (!getTeam(interaction.user.id)) { await interaction.reply({ content: 'Set a team first with /team set.', ephemeral: true }); return; }
        if (t.participants.includes(interaction.user.id)) { await interaction.reply({ content: "You're already in.", ephemeral: true }); return; }
        t.participants.push(interaction.user.id);
        saveData(data);
        await interaction.reply(`✅ ${getTeam(interaction.user.id).name} joined! (${t.participants.length} teams so far)`);
        return;
      }
      if (sub === 'leave') {
        const t = getTournament(guildId);
        if (!t || t.status !== 'registration') { await interaction.reply({ content: 'No open registration to leave.', ephemeral: true }); return; }
        t.participants = t.participants.filter((id) => id !== interaction.user.id);
        saveData(data);
        await interaction.reply('✅ You left the tournament.');
        return;
      }
      if (sub === 'addai') {
        if (!isAdmin) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        const t = getTournament(guildId);
        if (!t || t.status !== 'registration') { await interaction.reply({ content: 'No tournament in registration.', ephemeral: true }); return; }
        const count = interaction.options.getInteger('count');
        const difficulty = interaction.options.getString('difficulty') || 'medium';
        t.aiIds = t.aiIds || [];
        const added = [];
        for (let i = 0; i < count; i++) {
          const aiId = await spawnAIOpponent(difficulty, interaction.guild);
          t.aiIds.push(aiId);
          t.participants.push(aiId);
          added.push(getTeam(aiId).name);
        }
        saveData(data);
        await interaction.reply({ embeds: [new EmbedBuilder().setTitle(`🤖 Added ${count} AI team${count > 1 ? 's' : ''}`).setDescription(added.join('\n')).setColor(0x3498db)] });
        return;
      }
      if (sub === 'creategroups') {
        if (!isAdmin) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        const t = getTournament(guildId);
        if (!t || t.status !== 'registration') { await interaction.reply({ content: 'No tournament in registration. Create one first with `/tournament create`.', ephemeral: true }); return; }
        const numGroups = interaction.options.getInteger('num_groups');
        if (numGroups > t.participants.length) {
          await interaction.reply({ content: `Only ${t.participants.length} teams have joined — can't split into ${numGroups} groups yet.`, ephemeral: true });
          return;
        }
        const groups = drawGroups(t.participants, numGroups);
        t.groups = groups;
        t.groupMatches = groups.map((g) => buildRoundRobin(g));
        t.status = 'groups';
        saveData(data);
        await interaction.reply({ embeds: [groupsEmbed(t, `🏆 ${tournamentDisplayName(t)} — Group Stage Draw`, false)] });
        return;
      }
      if (sub === 'playgroups') {
        if (!isAdmin) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        const t = getTournament(guildId);
        if (!t || t.status !== 'groups') { await interaction.reply({ content: 'No group stage in progress.', ephemeral: true }); return; }
        await interaction.reply('⏳ Simulating all remaining group matches...');
        for (const groupMatches of t.groupMatches) {
          for (const m of groupMatches) {
            if (m.played) continue;
            const result = simulateMatchInstant(m.p1, m.p2);
            m.goalsA = result.goalsA; m.goalsB = result.goalsB; m.played = true;
          }
        }
        saveData(data);
        const doneNote = t.format === 'groups_only' ? 'Check `/tournament standings`, then an admin can run `/tournament finish` when ready.' : 'Check `/tournament standings`.';
        await interaction.followUp(`✅ Group stage matches complete! ${doneNote}`);
        return;
      }
      if (sub === 'standings') {
        const t = getTournament(guildId);
        if (!t?.groups) { await interaction.reply({ content: 'No group stage set up.', ephemeral: true }); return; }
        await interaction.reply({ embeds: [groupsEmbed(t, `📊 ${tournamentDisplayName(t)} — Standings`, true)] });
        return;
      }
      if (sub === 'advancegroups') {
        if (!isAdmin) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        const t = getTournament(guildId);
        if (!t?.groups) { await interaction.reply({ content: 'No group stage set up.', ephemeral: true }); return; }
        if (t.format === 'groups_only') { await interaction.reply({ content: 'This tournament is "group stage only" — there\'s no knockout bracket to advance to. Use `/tournament finish` instead.', ephemeral: true }); return; }
        const top = interaction.options.getInteger('top');
        const bestExtra = interaction.options.getInteger('best_extra') || 0;
        const advancers = [];
        const nextBest = [];
        t.groups.forEach((g, i) => {
          const table = groupStandings(g, t.groupMatches[i]);
          advancers.push(...table.slice(0, top).map((row) => row.id));
          if (table[top]) nextBest.push(table[top]); // best of the rest, e.g. 3rd place when top = 2
        });
        // Like the 48-team World Cup: 12 groups, top 2 + the 8 best third-placed teams = 32.
        nextBest.sort((a, b) => (b.pts - a.pts) || ((b.gf - b.ga) - (a.gf - a.ga)) || (b.gf - a.gf));
        advancers.push(...nextBest.slice(0, bestExtra).map((row) => row.id));
        if (![2, 4, 8, 16, 32].includes(advancers.length)) {
          await interaction.reply({ content: `Advancing produces ${advancers.length} teams, which isn't a valid knockout size (2/4/8/16/32). Adjust "top", "best_extra" or the group count (12 groups: top 2 + 8 best third-placed = 32).`, ephemeral: true });
          return;
        }
        t.rounds = [buildKnockoutRound(advancers)];
        t.status = 'knockout';
        t.knockoutPending = true; // draw is out; matches wait for /tournament start
        t.channelId = interaction.channel.id;
        saveData(data);
        await interaction.reply(`✅ ${advancers.length} teams advance to the ${roundNameForSize(advancers.length)}! Here's the knockout draw — nothing has been played yet. Run \`/tournament start\` when you're ready to kick off.`);
        const shown = await sendBracketImage(interaction.channel, t, { title: `🏆 ${tournamentDisplayName(t)} — Knockout draw` });
        if (!shown) {
          const lines = t.rounds[0].map((m) => `${getTeam(m.p1)?.name || '???'} vs ${getTeam(m.p2)?.name || '???'}`);
          await interaction.channel.send({ embeds: [new EmbedBuilder().setTitle(`🏆 ${roundNameForSize(advancers.length)} draw`).setDescription(lines.join('\n')).setColor(0x3498db)] });
        }
        return;
      }
      if (sub === 'finish') {
        if (!isAdmin) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        const t = getTournament(guildId);
        if (!t?.groups) { await interaction.reply({ content: 'No group stage set up.', ephemeral: true }); return; }
        const allPlayed = t.groupMatches.every((gm) => gm.every((m) => m.played));
        if (!allPlayed) { await interaction.reply({ content: 'Not all group matches have been played yet — run `/tournament playgroups` first.', ephemeral: true }); return; }
        // Champion = winner of their group (by pts, then GD, then GF); if there's
        // more than one group, the best group-winner by the same tiebreakers
        // takes the overall title.
        const groupWinners = t.groups.map((g, i) => groupStandings(g, t.groupMatches[i])[0]);
        groupWinners.sort((a, b) => (b.pts - a.pts) || ((b.gf - b.ga) - (a.gf - a.ga)) || (b.gf - a.gf));
        const championId = groupWinners[0].id;
        await crownChampion(interaction.guild, championId);
        await interaction.reply(`✅ Final standings are in — the tournament is decided! Check the result above.`);
        return;
      }
      if (sub === 'start') {
        if (!isAdmin) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        const t = getTournament(guildId);
        if (t && t.status === 'knockout' && t.knockoutPending) {
          t.knockoutPending = false;
          t.channelId = interaction.channel.id;
          saveData(data);
          await interaction.reply(`✅ ${tournamentDisplayName(t)} knockout is starting! First match coming up...`);
          await startNextKnockoutMatch(interaction.guild);
          return;
        }
        if (!t || t.status !== 'registration') { await interaction.reply({ content: 'No tournament in registration.', ephemeral: true }); return; }
        if (t.format === 'groups_only') { await interaction.reply({ content: 'This tournament is "group stage only" — use `/tournament creategroups` instead of `/tournament start`.', ephemeral: true }); return; }
        if (t.participants.length !== t.size) { await interaction.reply({ content: `Need exactly ${t.size} participants (have ${t.participants.length}).`, ephemeral: true }); return; }
        t.rounds = [buildKnockoutRound(t.participants)];
        t.status = 'knockout';
        t.channelId = interaction.channel.id;
        saveData(data);
        await interaction.reply(`✅ ${tournamentDisplayName(t)} is starting! First match coming up...`);
        await sendBracketImage(interaction.channel, t, { title: `🏆 ${tournamentDisplayName(t)} — Bracket` });
        await startNextKnockoutMatch(interaction.guild);
        return;
      }
      if (sub === 'bracket' || sub === 'status') {
        const t = getTournament(guildId);
        if (!t) { await interaction.reply({ content: 'No tournament right now.', ephemeral: true }); return; }
        if (t.status === 'registration') { await interaction.reply(`**${tournamentDisplayName(t)}** — Registration: ${t.participants.length} teams joined.`); return; }
        if (t.status === 'groups') {
          const hint = t.format === 'groups_only' ? 'use `/tournament standings`, then `/tournament finish` once all matches are played.' : 'use `/tournament standings`.';
          await interaction.reply(`Group stage in progress — ${hint}`);
          return;
        }
        if (t.status === 'completed' && (!t.rounds || t.rounds.length === 0)) {
          await interaction.reply(`**${tournamentDisplayName(t)}** — Champion: ${getTeam(t.champion)?.name || 'Unknown'} (decided by group standings).`);
          return;
        }
        await interaction.deferReply();
        const sentImage = await sendBracketImage(interaction.channel, t, { footer: t.status === 'completed' ? `Champion: ${getTeam(t.champion)?.name || 'Unknown'}` : undefined });
        if (sentImage) { await interaction.deleteReply().catch(() => {}); return; }
        const currentRound = t.rounds[t.rounds.length - 1];
        const lines = currentRound.map((m) => {
          const p1Name = getTeam(m.p1)?.name || '???';
          const p2Name = getTeam(m.p2)?.name || '???';
          return m.winner ? `~~${p1Name} vs ${p2Name}~~ → **${getTeam(m.winner).name}**` : `${p1Name} vs ${p2Name}`;
        });
        const embed = new EmbedBuilder().setTitle(`🏆 ${tournamentDisplayName(t)} — ${roundNameForSize(currentRound.length * 2)}`).setDescription(lines.join('\n')).setColor(0x3498db);
        if (t.status === 'completed') embed.setFooter({ text: `Champion: ${getTeam(t.champion)?.name || 'Unknown'}` });
        await interaction.editReply({ embeds: [embed] });
        return;
      }
      if (sub === 'end') {
        if (!isAdmin) { await interaction.reply({ content: 'Admin only.', ephemeral: true }); return; }
        const t = getTournament(guildId);
        if (t?.aiIds) for (const aiId of t.aiIds) despawnAIOpponent(aiId);
        setTournament(guildId, null);
        saveData(data);
        await interaction.reply('✅ Tournament cancelled.');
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
