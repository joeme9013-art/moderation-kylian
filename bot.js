require('dotenv').config();
const {
  Client, GatewayIntentBits, PermissionsBitField, EmbedBuilder, SlashCommandBuilder, REST, Routes,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, AttachmentBuilder,
  StringSelectMenuBuilder, RoleSelectMenuBuilder, ChannelSelectMenuBuilder, UserSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, ChannelType,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const os = require('os');

// GuildMessages + MessageContent are needed for FlagsDex: catching a
// spawned flag works by typing its name in the spawn channel, same as
// real Ballsdex. MessageContent is a privileged intent — turn it on in
// the Discord Developer Portal under your bot's Bot tab ("Message
// Content Intent"), or catching will silently never trigger.
// GuildVoiceStates is needed for /vc join/say/leave (joining a voice
// channel and reading who's in it).
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates] });

// --- Voice (/vc) support ------------------------------------------------
// Lazy/optional, same pattern as the canvas flag-pixelation feature below:
// if the extra npm packages aren't installed, /vc just replies that voice
// isn't set up instead of crashing the whole bot on startup. To enable it,
// add these to package.json and redeploy:
//   npm install @discordjs/voice libsodium-wrappers opusscript ffmpeg-static
// (libsodium-wrappers + opusscript are pure-JS, so no native build step is
// needed on Render's free tier; ffmpeg-static ships its own ffmpeg binary
// for transcoding the TTS mp3 into Discord-playable Opus audio.)
let voiceLib = null;
try {
  voiceLib = require('@discordjs/voice');
  require('libsodium-wrappers'); // encryption — @discordjs/voice finds this on its own at runtime
  require('opusscript'); // pure-JS Opus encoder — @discordjs/voice finds this on its own at runtime
  process.env.FFMPEG_PATH = require('ffmpeg-static');
} catch {
  voiceLib = null;
}
// guildId -> { connection, player, textQueue: [], processing: bool }
const voiceConnections = new Map();
async function joinVc(channel) {
  const { joinVoiceChannel, createAudioPlayer, NoSubscriberBehavior, entersState, VoiceConnectionStatus } = voiceLib;
  const existing = voiceConnections.get(channel.guild.id);
  if (existing && existing.connection.joinConfig.channelId === channel.id) return existing;
  if (existing) { existing.connection.destroy(); voiceConnections.delete(channel.guild.id); }
  const connection = joinVoiceChannel({ channelId: channel.id, guildId: channel.guild.id, adapterCreator: channel.guild.voiceAdapterCreator, selfDeaf: true });
  await entersState(connection, VoiceConnectionStatus.Ready, 15000);
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
  connection.subscribe(player);
  const entry = { connection, player, textQueue: [], processing: false };
  voiceConnections.set(channel.guild.id, entry);
  return entry;
}
// Google Translate's unofficial TTS endpoint — free, no API key, but caps
// out around 200 characters per request, hence chunkSpeechText below.
function fetchTtsStream(text, lang) {
  return new Promise((resolve, reject) => {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(text)}&tl=${lang}&client=tw-ob&ttsspeed=1`;
    require('https').get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } }, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`TTS request failed (${res.statusCode})`)); return; }
      resolve(res);
    }).on('error', reject);
  });
}
function chunkSpeechText(text, max = 200) {
  const words = text.trim().split(/\s+/);
  const chunks = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length > max) { if (cur) chunks.push(cur); cur = w; } else cur = next;
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [text.slice(0, max)];
}
// Queues `text` to be spoken in whichever voice channel the bot is already
// connected to in this guild, one chunk at a time so overlapping /vc say
// calls don't talk over each other.
async function enqueueSpeech(guild, text) {
  const entry = voiceConnections.get(guild.id);
  if (!entry) throw new Error('not-connected');
  const { createAudioResource, StreamType, AudioPlayerStatus, entersState } = voiceLib;
  entry.textQueue.push(...chunkSpeechText(text));
  if (entry.processing) return;
  entry.processing = true;
  while (entry.textQueue.length) {
    const chunk = entry.textQueue.shift();
    try {
      const stream = await fetchTtsStream(chunk, 'en');
      const resource = createAudioResource(stream, { inputType: StreamType.Arbitrary });
      entry.player.play(resource);
      await entersState(entry.player, AudioPlayerStatus.Playing, 15000).catch(() => {});
      await new Promise((resolve) => { entry.player.once(AudioPlayerStatus.Idle, resolve); });
    } catch (err) {
      console.error('TTS playback error:', err);
    }
  }
  entry.processing = false;
}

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
// Genuinely per-server settings — each server's admins tune these
// independently (spawn channel, local moderation, local rarity tuning,
// local custom flags, local bot-admin grants).
const GUILD_KEYS = ['flagConfig', 'flagBlacklist', 'flagTradeHistory', 'flagRarity', 'flagLuck', 'flagCustom', 'flagBotAdmins'];
// Everything about a PERSON (their collection, friends/blocks, privacy,
// achievements) or a bot-wide EVENT now lives here instead of nested under
// one server — so adding the bot to a new server no longer "loses" your
// catches, and an event run anywhere is visible everywhere. See
// migrateGuildScopedToGlobal() in loadData() for the one-time upgrade from
// older saves that had these nested per-guild.
const GLOBAL_KEYS = ['flagCollections', 'flagFriends', 'flagBlocked', 'flagPrivate', 'flagAchievements', 'flagGivenCount', 'flagEvents', 'flagActiveEvent', 'flagEventHistory', 'flagCatchSeq', 'flagDisabled', 'flagNoTrade'];
function newGuildStore() {
  return {
    // FlagsDex (Ballsdex-style collect/catch/trade game, reskinned to country flags)
    flagConfig: { channelId: null, enabled: false, minMinutes: 10, maxMinutes: 15, tips: true, lockdown: false, cardColor: null }, // cardColor: '#rrggbb' or null — tints the collection card background for ordinary (non-special) catches, set via /flagsconfig cardcolor
    flagBlacklist: {}, // userId -> { reason, by, at }
    flagTradeHistory: {}, // userId -> [{ withUserId, gave: [code,...], got: [code,...], at }] (capped)
    flagRarity: {}, // countryCode -> spawn weight override (default 10)
    flagLuck: null, // { multiplier: 2|4|8, until, startedAt } or null — `until: null` means indefinite, same convention as flagActiveEvent
    flagCustom: {}, // code ('custom:<name>') -> { name, code, imageUrl, addedBy, at } — admin-made flags local to this server, behave like historical ones (admin spawn/give only)
    flagBotAdmins: [], // [userId,...] — users granted bot-admin access via /flagsadmin admins add, on top of anyone with real Discord Administrator permission
  };
}
function newGlobalStore() {
  return {
    flagCollections: {}, // userId -> [{ id, code, name, special, caughtAt, favorite }] — follows the person across every server the bot is in
    flagFriends: {}, // userId -> [userId,...]
    flagBlocked: {}, // userId -> [userId,...]
    flagPrivate: {}, // userId -> true if they've hidden their collection from others
    flagAchievements: {}, // userId -> [achievementId,...] unlocked
    flagGivenCount: {}, // userId -> how many flags they've given away for free (for the Generous achievement)
    flagEvents: {}, // name -> { names: [countryName,...], chance } — reusable event templates, shared bot-wide
    flagActiveEvent: null, // { name, until, startedAt } or null — `until: null` means indefinite (runs until manually stopped); running everywhere at once, not just the server that started it
    flagEventHistory: [], // [{ name, startedAt, endedAt }] — past runs of an event, most recent first (capped), so a finished event is easy to find and start again
    flagCatchSeq: 0, // running counter for each caught flag's serial/"dex" number — same idea as real Ballsdex's `ball.pk` catch-order id, shown as `#<hex>` on every catch
    flagDisabled: {}, // countryCode -> true — same idea as real Ballsdex's Ball.enabled=false: stops it spawning and drops it from completion totals, bot-wide
    flagNoTrade: {}, // countryCode -> true — same idea as real Ballsdex's Ball.tradeable=false: still catchable, but can't be traded, bot-wide
  };
}
function currentGuildId() { return guildContext.getStore()?.guildId || '__global__'; }
// True for a real Discord server Administrator OR anyone granted bot-admin
// access via /flagsadmin admins add — used for every /flagsconfig and
// /flagsadmin gate, and to decide who's allowed to claim the Admin Ball.
// Hardcoded, always-on bot-admin — works on every server, regardless of
// that server's own /flagsadmin admins list or real Discord permissions.
const HARDCODED_BOT_ADMINS = ['1198527966972477505'];
function hasFlagAdmin(member) {
  if (!member) return false;
  if (HARDCODED_BOT_ADMINS.includes(member.id)) return true;
  if (member.permissions?.has?.(PermissionsBitField.Flags.Administrator)) return true;
  return (data.flagBotAdmins || []).includes(member.id);
}
function installGuildAccessors(obj) {
  obj.guilds ??= {};
  obj.global ??= newGlobalStore();
  const store = () => (obj.guilds[currentGuildId()] ??= newGuildStore());
  for (const key of GUILD_KEYS) {
    Object.defineProperty(obj, key, { get: () => store()[key], set: (v) => { store()[key] = v; }, enumerable: false, configurable: true });
  }
  // Global keys skip the per-guild store entirely and read/write straight
  // to obj.global — same person/same event everywhere the bot is in.
  for (const key of GLOBAL_KEYS) {
    Object.defineProperty(obj, key, { get: () => obj.global[key], set: (v) => { obj.global[key] = v; }, enumerable: false, configurable: true });
  }
  return obj;
}
// One-time upgrade for saves made before flagCollections/flagFriends/etc.
// became global: merges each existing guild's old per-key data forward
// into the new shared `global` store, so nobody's catches, friends,
// achievements or events vanish the first time this version boots.
// Guarded by the caller on `!raw.global` so it only ever runs once.
function migrateGuildScopedToGlobal(guilds, global) {
  for (const gid of Object.keys(guilds)) {
    const g = guilds[gid];
    if (!g) continue;
    if (g.flagCollections) {
      for (const uid of Object.keys(g.flagCollections)) {
        const mine = (global.flagCollections[uid] ??= []);
        const seen = new Set(mine.map((i) => i.id));
        for (const inst of g.flagCollections[uid] || []) if (!seen.has(inst.id)) { mine.push(inst); seen.add(inst.id); }
      }
    }
    if (g.flagFriends) {
      for (const uid of Object.keys(g.flagFriends)) {
        const mine = (global.flagFriends[uid] ??= []);
        for (const fid of g.flagFriends[uid] || []) if (!mine.includes(fid)) mine.push(fid);
      }
    }
    if (g.flagBlocked) {
      for (const uid of Object.keys(g.flagBlocked)) {
        const mine = (global.flagBlocked[uid] ??= []);
        for (const bid of g.flagBlocked[uid] || []) if (!mine.includes(bid)) mine.push(bid);
      }
    }
    if (g.flagPrivate) {
      for (const uid of Object.keys(g.flagPrivate)) {
        if (!(uid in global.flagPrivate)) global.flagPrivate[uid] = g.flagPrivate[uid];
      }
    }
    if (g.flagAchievements) {
      for (const uid of Object.keys(g.flagAchievements)) {
        const mine = (global.flagAchievements[uid] ??= []);
        for (const a of g.flagAchievements[uid] || []) if (!mine.includes(a)) mine.push(a);
      }
    }
    if (g.flagGivenCount) {
      for (const uid of Object.keys(g.flagGivenCount)) {
        global.flagGivenCount[uid] = (global.flagGivenCount[uid] || 0) + (g.flagGivenCount[uid] || 0);
      }
    }
    if (g.flagEvents) {
      for (const name of Object.keys(g.flagEvents)) {
        if (!(name in global.flagEvents)) global.flagEvents[name] = g.flagEvents[name];
      }
    }
    if (g.flagEventHistory && g.flagEventHistory.length) {
      global.flagEventHistory = (global.flagEventHistory || []).concat(g.flagEventHistory);
    }
    if (g.flagActiveEvent && !global.flagActiveEvent) {
      global.flagActiveEvent = g.flagActiveEvent;
    }
    if (typeof g.flagCatchSeq === 'number') {
      global.flagCatchSeq = Math.max(global.flagCatchSeq || 0, g.flagCatchSeq);
    }
    // Clean up the now-redundant per-guild copies so old duplicate data
    // doesn't keep sitting in the save file.
    delete g.flagCollections; delete g.flagFriends; delete g.flagBlocked; delete g.flagPrivate;
    delete g.flagAchievements; delete g.flagGivenCount; delete g.flagEvents; delete g.flagActiveEvent;
    delete g.flagEventHistory; delete g.flagCatchSeq;
  }
  // Keep history sane after merging multiple guilds' pasts together.
  if (global.flagEventHistory && global.flagEventHistory.length > 50) {
    global.flagEventHistory = global.flagEventHistory.slice(-50);
  }
}
function loadData() {
  // Always start from one fully-defaulted shape and merge whatever was
  // actually on disk on top of it, so no field is ever missing regardless
  // of whether the file existed yet (a brand-new deploy — which is EVERY
  // Render free-tier redeploy until the Upstash backup catches up, or the
  // very first deploy ever — otherwise starts from a bare object with
  // missing keys, which throws the first time any of them is touched).
  const raw = fs.existsSync(DATA_FILE) ? JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) : {};
  const p = { guilds: raw.guilds || {}, global: { ...newGlobalStore(), ...(raw.global || {}) } };
  // Every server store always has the full default shape (no missing keys).
  for (const gid of Object.keys(p.guilds)) p.guilds[gid] = { ...newGuildStore(), ...p.guilds[gid] };
  // First boot after the global-data update: fold every guild's old
  // per-key data (collections, friends, events, ...) into the new shared
  // store once, so nothing gets silently dropped.
  if (!raw.global) migrateGuildScopedToGlobal(p.guilds, p.global);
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

// ------------------------------------------------------------
// Optional cloud backup #2 (Supabase Postgres free tier). Works exactly
// like the Upstash backup above — the whole `data` object is stored as
// one JSONB blob in a single row, not a real relational schema, since the
// rest of this file is already built entirely around one big JSON object
// (GUILD_KEYS/GLOBAL_KEYS/loadData/saveData). This is the simplest way to
// get a real, durable, 24/7 database under the bot without rewriting its
// whole data model. Set SUPABASE_DB_URL (the "Connection string" from
// Supabase → Project Settings → Database — use the "Transaction pooler"
// one) on Render to turn this on. If BOTH Upstash and Supabase are set,
// Supabase is treated as the primary source on boot and both get written
// to on every save, so either one alone is enough to recover from.
// ------------------------------------------------------------
const SUPABASE_DB_URL = cleanEnv(process.env.SUPABASE_DB_URL);
let pgPool = null;
if (SUPABASE_DB_URL) {
  try {
    const { Pool } = require('pg');
    pgPool = new Pool({ connectionString: SUPABASE_DB_URL, ssl: { rejectUnauthorized: false }, max: 3 });
    pgPool.on('error', (err) => console.error('Supabase pool error (ignored, will retry next save):', err.message));
  } catch (err) {
    console.error("SUPABASE_DB_URL is set but the 'pg' package isn't installed — run `npm install pg` (or add it to package.json) and redeploy. Falling back to Upstash/local file for now.");
    pgPool = null;
  }
}
async function ensureSupabaseTable() {
  if (!pgPool) return;
  await pgPool.query('CREATE TABLE IF NOT EXISTS bot_data (id INT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
}
async function pullFromSupabase() {
  if (!pgPool) return false;
  try {
    await ensureSupabaseTable();
    const { rows } = await pgPool.query('SELECT data FROM bot_data WHERE id = 1');
    if (rows.length) {
      fs.writeFileSync(DATA_FILE, JSON.stringify(rows[0].data));
      console.log('Restored saved data from Supabase.');
      return true;
    }
    console.log('No saved data in Supabase yet — starting fresh (or restoring from Upstash below).');
    return false;
  } catch (err) {
    console.error(`CLOUD LOAD FAILED: Supabase query failed (${err.message}) — check SUPABASE_DB_URL on Render. Falling back to Upstash/local file.`);
    return false;
  }
}
let pgDirty = false, pgTimer = null, pgLatest = null, pgLoggedOk = false;
async function pushToSupabaseNow() {
  if (!pgPool || !pgDirty || !pgLatest) return;
  pgDirty = false;
  try {
    await ensureSupabaseTable();
    await pgPool.query(
      'INSERT INTO bot_data (id, data, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = now()',
      [JSON.stringify(pgLatest)],
    );
    if (!pgLoggedOk) { pgLoggedOk = true; console.log('Cloud save OK — wrote data to Supabase.'); }
  } catch (err) {
    pgDirty = true;
    console.error('CLOUD SAVE FAILED: could not save data to Supabase:', err.message);
  }
}
function pushToSupabase(dataObj) {
  if (!pgPool) return;
  pgLatest = dataObj; pgDirty = true;
  if (!pgTimer) pgTimer = setTimeout(() => { pgTimer = null; pushToSupabaseNow(); }, 5000);
}

async function pullRemoteData() {
  const gotFromSupabase = await pullFromSupabase();
  if (gotFromSupabase) return;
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
      console.log('Restored saved data from Upstash.');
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
    try {
      if (pgLatest) { pgDirty = true; await Promise.race([pushToSupabaseNow(), new Promise((r) => setTimeout(r, 6000))]); }
      if (remoteLatest) { remoteDirty = true; await Promise.race([pushRemoteNow(), new Promise((r) => setTimeout(r, 6000))]); }
    } catch {}
    process.exit(0);
  });
}
console.log(pgPool
  ? 'Cloud save: ON (Supabase) — data survives Render redeploys.'
  : (UPSTASH_URL && UPSTASH_TOKEN
    ? 'Cloud save: ON (Upstash) — data survives Render redeploys.'
    : 'Cloud save: OFF — set SUPABASE_DB_URL (or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN) or data is lost on every redeploy/restart!'));

function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  pushToSupabase(data);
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
const CARD_FONT = 'FlagsDexCardFont';
let cardFontReady = false;
try {
  canvasLib = require('@napi-rs/canvas');
  for (const f of ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf', '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']) {
    try { if (fs.existsSync(f)) { canvasLib.GlobalFonts.registerFromPath(f, CARD_FONT); cardFontReady = true; break; } } catch {}
  }
} catch { canvasLib = null; }
// @napi-rs/canvas ships with no font of its own — if the container it's
// running in (Render's free tier, for example) has no system fonts
// installed, text drawn on the FlagsDex collection card (see
// renderFlagCard) would silently come out blank. As a one-time fallback,
// download a free, open-licensed font and register it under the same
// family name so the card renderer never has to care which source won.
async function ensureCardFont() {
  if (!canvasLib || cardFontReady) return;
  try {
    const fontPath = path.join(os.tmpdir(), 'flagsdex-card-font.ttf');
    if (!fs.existsSync(fontPath)) {
      const res = await fetch('https://raw.githubusercontent.com/google/fonts/main/ofl/baloo2/Baloo2%5Bwght%5D.ttf');
      if (!res.ok) throw new Error(`download failed: ${res.status}`);
      fs.writeFileSync(fontPath, Buffer.from(await res.arrayBuffer()));
    }
    canvasLib.GlobalFonts.registerFromPath(fontPath, CARD_FONT);
    cardFontReady = true;
    console.log('FlagsDex card font ready (downloaded fallback).');
  } catch (err) {
    console.error('Could not set up a font for FlagsDex cards — card text may render blank:', err.message || err);
  }
}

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

  new SlashCommandBuilder().setName('battle').setDescription('Battle another player with your caught flags — up to 7 each.')
    .addSubcommand((s) => s.setName('challenge').setDescription('Challenge someone to a flag battle.')
      .addUserOption((o) => o.setName('opponent').setDescription('Who to challenge').setRequired(true)))
    .addSubcommand((s) => s.setName('team').setDescription('Pick your lineup (1-7 flags, in fighting order) for your accepted battle.')
      .addStringOption((o) => o.setName('flag1').setDescription('Flag 1 (sent out first)').setRequired(true).setAutocomplete(true))
      .addStringOption((o) => o.setName('flag2').setDescription('Flag 2').setRequired(false).setAutocomplete(true))
      .addStringOption((o) => o.setName('flag3').setDescription('Flag 3').setRequired(false).setAutocomplete(true))
      .addStringOption((o) => o.setName('flag4').setDescription('Flag 4').setRequired(false).setAutocomplete(true))
      .addStringOption((o) => o.setName('flag5').setDescription('Flag 5').setRequired(false).setAutocomplete(true))
      .addStringOption((o) => o.setName('flag6').setDescription('Flag 6').setRequired(false).setAutocomplete(true))
      .addStringOption((o) => o.setName('flag7').setDescription('Flag 7').setRequired(false).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('cancel').setDescription('Cancel your pending or in-progress battle.')),

  new SlashCommandBuilder().setName('vc').setDescription('Have the bot join a voice channel and speak using text-to-speech.')
    .addSubcommand((s) => s.setName('join').setDescription('Join a voice channel (defaults to the one you\'re in).')
      .addChannelOption((o) => o.setName('channel').setDescription('Voice channel to join').setRequired(false).addChannelTypes(ChannelType.GuildVoice)))
    .addSubcommand((s) => s.setName('say').setDescription('Speak some text out loud in voice chat.')
      .addStringOption((o) => o.setName('text').setDescription('What to say').setRequired(true).setMaxLength(500)))
    .addSubcommand((s) => s.setName('leave').setDescription('Leave the voice channel.')),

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
    .addSubcommand((s) => s.setName('status').setDescription('Show the current FlagsDex configuration.'))
    .addSubcommand((s) => s.setName('cardcolor').setDescription('Set (or clear) a custom accent color for ordinary collection cards here.')
      .addStringOption((o) => o.setName('hex').setDescription('Hex color like #3498db — leave blank to reset to the default rarity colors').setRequired(false))),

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
        .addStringOption((o) => o.setName('name').setDescription('Custom flag to delete').setRequired(true).setAutocomplete(true))))
    .addSubcommandGroup((g) => g.setName('admins').setDescription('Grant/revoke bot-admin access to /flagsadmin, without real Discord Administrator permission.')
      .addSubcommand((s) => s.setName('add').setDescription('Make someone a bot admin here.')
        .addUserOption((o) => o.setName('user').setDescription('Who to make a bot admin').setRequired(true)))
      .addSubcommand((s) => s.setName('remove').setDescription('Revoke someone\'s bot-admin access.')
        .addUserOption((o) => o.setName('user').setDescription('Who to remove').setRequired(true)))
      .addSubcommand((s) => s.setName('list').setDescription('List current bot admins.')))
    .addSubcommandGroup((g) => g.setName('catalog').setDescription('Bot-wide: disable a country from spawning, or block it from trading.')
      .addSubcommand((s) => s.setName('disable').setDescription('Stop a country from spawning and drop it from completion totals, everywhere.')
        .addStringOption((o) => o.setName('country').setDescription('Which country').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('enable').setDescription('Re-enable a disabled country.')
        .addStringOption((o) => o.setName('country').setDescription('Which country').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('block-trade').setDescription('Stop a country from being traded, everywhere (still catchable).')
        .addStringOption((o) => o.setName('country').setDescription('Which country').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('allow-trade').setDescription('Allow a previously trade-blocked country to be traded again.')
        .addStringOption((o) => o.setName('country').setDescription('Which country').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('list').setDescription('List every disabled or trade-blocked country.'))),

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

// The Admin Ball — a single, ultra-powerful one-off flag that only exists
// via /flagsadmin spawn/give, and that only an admin (real Discord
// Administrator, or someone granted bot-admin access via /flagsadmin admins
// add) is allowed to actually claim — see the admin-only guard in
// finalizeCatch. A neutral, apolitical heraldic crown icon from Wikimedia
// Commons, fitting the "Admin" theme without being any real nation's flag.
const ADMIN_FLAGS = [
  { name: 'Admin Ball', file: 'Heraldic Imperial Crown (Common).svg' },
].map((h) => ({ name: h.name, code: `admin:${h.name}`, file: h.file, adminOnly: true }));

function flagImageUrl(code) {
  if (typeof code === 'string' && (code.startsWith('hist:') || code.startsWith('prism:') || code.startsWith('admin:'))) {
    const pool = code.startsWith('hist:') ? HISTORICAL_FLAGS : code.startsWith('prism:') ? PRISMATIC_FLAGS : ADMIN_FLAGS;
    const h = pool.find((x) => x.code === code);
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

// Wikimedia Commons (used for historical/prismatic/admin flags) returns 403
// to requests with no informative User-Agent header — Discord's own link
// unfurler sends one, so a raw URL in a message still previews fine, but
// @napi-rs/canvas's image loader (and any plain fetch we make ourselves)
// does NOT set one by default, so those loads were silently failing (this
// is why the Prismatic card's artwork area came back blank). Routing every
// outside image load through this helper — fetch the bytes ourselves with a
// compliant UA, then hand canvas/Discord the bytes instead of the URL —
// fixes that, and doubles as how we turn a flag image into a plain
// attachment instead of posting a bare link.
async function fetchImageBuffer(url) {
  if (!url) return null;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'FlagsDexDiscordBot/1.0 (Discord flag-collecting game bot)' } });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch { return null; }
}

function resolveCountryGuess(raw) {
  const norm = normalizeGuess(raw);
  if (!norm) return null;
  const aliasTarget = FLAG_NAME_ALIASES[norm];
  const targetNorm = aliasTarget ? normalizeGuess(aliasTarget) : norm;
  return [...COUNTRIES, ...HISTORICAL_FLAGS, ...PRISMATIC_FLAGS, ...ADMIN_FLAGS, ...Object.values(data.flagCustom)].find((c) => normalizeGuess(c.name) === targetNorm) || null;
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
// Anti-dupe guard, modeled on real Ballsdex's `BallInstance.locked`: once a
// flag instance is offered in a trade, it's locked so it can't also be
// offered in a second trade (or given away) at the same time — without
// this, finalizing two trades that both include the same instance would
// hand it to both partners instead of just one. Runtime-only, like the
// trade sessions themselves — nothing to persist, since a dropped session
// is never resumed after a restart anyway.
const lockedInstanceIds = new Set();
function unlockSessionItems(session) {
  for (const inst of session.itemsA) lockedInstanceIds.delete(inst.id);
  for (const inst of session.itemsB) lockedInstanceIds.delete(inst.id);
}

// Active battle sessions (/battle) — runtime-only, never persisted, same
// pair-key convention as trades. `status`: 'pending' (challenge sent, not
// yet accepted) -> 'accepted' (both picking teams via /battle team) ->
// 'done' (resolved, entry removed).
const activeBattles = new Map();
function battleKey(guildId, idA, idB) { return [guildId, ...[idA, idB].sort()].join(':'); }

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
  { name: 'Ultra Rare', emoji: '🟣', minWeight: 1, maxWeight: 2, value: 1200, pct: 2, hp: [3000, 5000], atk: [3500, 5000], cardBg: ['#2d0a4e', '#6a1b9a'] },
  { name: 'Legendary', emoji: '🟠', minWeight: 3, maxWeight: 5, value: 600, pct: 4, hp: [2000, 3000], atk: [2500, 3500], cardBg: ['#5a2c00', '#e67e22'] },
  { name: 'Super Rare', emoji: '🔴', minWeight: 6, maxWeight: 10, value: 250, pct: 7, hp: [1300, 2000], atk: [1700, 2500], cardBg: ['#4a0a0a', '#c0392b'] },
  { name: 'Rare', emoji: '🔵', minWeight: 11, maxWeight: 18, value: 100, pct: 12, hp: [800, 1300], atk: [1000, 1700], cardBg: ['#0a1f4a', '#2980b9'] },
  { name: 'Uncommon', emoji: '🟢', minWeight: 19, maxWeight: 30, value: 40, pct: 25, hp: [400, 800], atk: [500, 1000], cardBg: ['#0a3a1f', '#27ae60'] },
  { name: 'Common', emoji: '⚪', minWeight: 31, maxWeight: Infinity, value: 15, pct: 50, hp: [150, 400], atk: [150, 500], cardBg: ['#3a3a3a', '#7f8c8d'] },
];
const HISTORICAL_TIER = { name: 'Mythic', emoji: '🏺', minWeight: 0, maxWeight: 0, value: 2000, hp: [4000, 6000], atk: [4000, 6000], cardBg: ['#4a3215', '#a9794a'] };
// Prismatic sits above even Mythic — the 3 flags in PRISMATIC_FLAGS above.
// Unlike historical flags, these CAN spawn naturally (see
// PRISMATIC_SPAWN_CHANCE in pickRandomCountry below), just unbelievably
// rarely, so finding one in the wild is a genuine, bragworthy event.
const PRISMATIC_TIER = { name: 'Prismatic', emoji: '🌈', minWeight: -1, maxWeight: -1, value: 15000, hp: [4000, 6000], atk: [6000, 9000], cardBg: 'rainbow' };
const PRISMATIC_SPAWN_CHANCE = 0.0001; // 0.01% per natural spawn roll
// Admin tier — sits above even Prismatic. Never spawns naturally (admin-only
// force-spawn/give, like Mythic), and only an admin is allowed to catch it —
// enforced in finalizeCatch, not just a display tier.
const ADMIN_TIER = { name: 'Admin', emoji: '🛡️', minWeight: -2, maxWeight: -2, value: 99999, hp: [99999, 99999], atk: [99999, 99999], cardBg: ['#1a0000', '#7a0000'] };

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
  if (typeof code === 'string' && code.startsWith('admin:')) return ADMIN_TIER;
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
  let hpMult = 1;
  let atkMult = 1;
  if (inst.special) { hpMult *= 1.2; atkMult *= 1.2; }
  if (inst.fromEvent) { hpMult *= 1.1; atkMult *= 1.1; }
  if (inst.easterEgg) { hpMult *= 1.15; atkMult *= 1.15; }
  // Real Ballsdex rolls an independent +/-20% attack_bonus and health_bonus
  // on every single catch (so two copies of the same ball are never
  // perfectly identical) and shows them in the catch message — same idea
  // here via rollStatBonus(), applied separately per stat.
  if (inst.healthBonus) hpMult *= 1 + inst.healthBonus / 100;
  if (inst.attackBonus) atkMult *= 1 + inst.attackBonus / 100;
  return { hp: Math.max(1, Math.round(base.hp * hpMult)), atk: Math.max(1, Math.round(base.atk * atkMult)) };
}
// -20..+20 inclusive, matching real Ballsdex's default max_attack_bonus/
// max_health_bonus of 20%.
function rollStatBonus() { return Math.floor(Math.random() * 41) - 20; }
// The `(#<hex>, +X%/-Y%)` tag real Ballsdex appends to every catch message —
// `serial` is this flag's catch-order number (this guild's running
// flagCatchSeq counter at the moment it was caught), shown in hex same as
// Ballsdex's `ball.pk:0X`.
function catchTag(inst) {
  const hex = (inst.serial || 0).toString(16).toUpperCase();
  const atkSign = inst.attackBonus >= 0 ? '+' : '';
  const hpSign = inst.healthBonus >= 0 ? '+' : '';
  return `\`(#${hex}, ${atkSign}${inst.attackBonus || 0}%/${hpSign}${inst.healthBonus || 0}%)\``;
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

// ------------------------------------------------------------
// Battle engine (/battle) — a simple, Pokémon-style 1v1-at-a-time team
// fight, up to 7 flags per side. Each flag's HP/Attack come straight from
// statsForInstance (the same card stats shown in /flags info), and its
// flavor SPECIAL_ABILITIES entry gets a real, numeric effect here instead
// of being pure flavor text.
// ------------------------------------------------------------
function fighterFromInstance(inst) {
  const stats = statsForInstance(inst);
  const ability = abilityForCode(inst.code);
  return {
    name: inst.name, code: inst.code, maxHp: stats.hp, hp: stats.hp, atk: stats.atk, ability,
    firstHitDealt: false, firstHitReceived: false, secondWindUsed: false, atkDebuff: 0, chained: false, hitsDealt: 0, frozenSkips: 0,
  };
}
// One attack from `attacker` onto `defender` — resolves miss/dodge/ability
// modifiers and returns { dmg, note }. Never returns a negative or
// non-integer amount, and a connecting hit always deals at least 1, so a
// duel can never stall out forever even with heavy damage reduction.
function resolveAttack(attacker, defender, turn) {
  if (attacker.ability.name !== 'Dead Aim' && Math.random() < 0.05) return { dmg: 0, note: `${attacker.name}'s attack missed!` };
  if (defender.ability.name === 'Shadow Step' && Math.random() < 0.15) return { dmg: 0, note: `${defender.name} dodged with Shadow Step!` };
  let dmg = attacker.atk * (0.85 + Math.random() * 0.3);
  let note = null;
  if ((attacker.ability.name === 'Surge Strike' || attacker.ability.name === 'Prism Burst') && !attacker.firstHitDealt) {
    dmg *= attacker.ability.name === 'Surge Strike' ? 1.5 : 1.4;
    note = `${attacker.name} unleashed ${attacker.ability.name}!`;
  }
  if (attacker.ability.name === 'Overclock') {
    attacker.hitsDealt += 1;
    if (attacker.hitsDealt % 3 === 0) { dmg *= 1.5; note = `${attacker.name} landed a critical hit (Overclock)!`; }
  }
  if (attacker.ability.name === 'Last Stand') dmg *= 1 + (1 - attacker.hp / attacker.maxHp);
  if (attacker.atkDebuff) dmg *= (1 - attacker.atkDebuff);
  if (defender.ability.name === 'Iron Guard' && !defender.firstHitReceived) {
    dmg *= 0.25;
    note = `${defender.name}'s Iron Guard absorbed most of the hit!`;
  }
  if (defender.ability.name === 'Adaptive Plating') dmg *= Math.max(0.7, 1 - Math.min(0.3, turn * 0.02));
  dmg = Math.max(1, Math.round(dmg));
  attacker.firstHitDealt = true;
  defender.firstHitReceived = true;
  if (attacker.ability.name === 'Binding Chains' && !defender.chained) {
    defender.atkDebuff += 0.1;
    defender.chained = true;
    note = `${attacker.name}'s Binding Chains weakened ${defender.name}!`;
  }
  return { dmg, note };
}
// Simulates one flag against another until one hits 0 HP (or a 60-turn
// safety cap is hit, in which case whoever has more HP% left wins the tie).
// `a` and `b` are mutated in place (fighterFromInstance objects).
function simulateDuel(a, b) {
  const first = (a.ability.name === 'Gale Force') !== (b.ability.name === 'Gale Force')
    ? (a.ability.name === 'Gale Force' ? 'a' : 'b')
    : (a.atk >= b.atk ? 'a' : 'b');
  const order = first === 'a' ? ['a', 'b'] : ['b', 'a'];
  const combatants = { a, b };
  const notes = [];
  let turn = 0;
  while (a.hp > 0 && b.hp > 0 && turn < 60) {
    turn += 1;
    for (const key of order) {
      const attacker = combatants[key];
      const defender = combatants[key === 'a' ? 'b' : 'a'];
      if (attacker.hp <= 0 || defender.hp <= 0) continue;
      if (attacker.frozenSkips > 0) { attacker.frozenSkips -= 1; continue; }
      const hits = attacker.ability.name === 'Riptide' ? 2 : 1;
      for (let h = 0; h < hits; h += 1) {
        if (attacker.hp <= 0 || defender.hp <= 0) break;
        const res = resolveAttack(attacker, defender, turn);
        defender.hp = Math.max(0, defender.hp - res.dmg);
        if (res.note && notes.length < 4) notes.push(res.note);
        if (attacker.ability.name === 'Drain Touch' && res.dmg > 0) {
          attacker.hp = Math.min(attacker.maxHp, attacker.hp + Math.round(res.dmg * 0.3));
        }
        if (attacker.ability.name === 'Scorch' && res.dmg > 0) {
          defender.hp = Math.max(0, defender.hp - Math.max(1, Math.round(defender.maxHp * 0.03)));
        }
        if (attacker.ability.name === 'Deep Freeze' && res.dmg > 0 && Math.random() < 0.2) {
          defender.frozenSkips += 1;
          if (notes.length < 4) notes.push(`${defender.name} was frozen solid!`);
        }
        if (defender.ability.name === 'Second Wind' && !defender.secondWindUsed && defender.hp > 0 && defender.hp <= defender.maxHp * 0.5) {
          defender.secondWindUsed = true;
          defender.hp = Math.min(defender.maxHp, defender.hp + Math.round(defender.maxHp * 0.25));
          if (notes.length < 4) notes.push(`${defender.name} used Second Wind to heal up!`);
        }
      }
    }
  }
  let winner;
  if (a.hp <= 0 && b.hp <= 0) winner = a.hp === b.hp ? 'draw' : (a.hp > b.hp ? 'a' : 'b');
  else if (a.hp <= 0) winner = 'b';
  else if (b.hp <= 0) winner = 'a';
  else winner = (a.hp / a.maxHp >= b.hp / b.maxHp) ? 'a' : 'b'; // 60-turn timeout — higher remaining HP% wins
  return { winner, turns: turn, notes };
}
// Simulates a whole team battle — each side sends its flags in one at a
// time, in the order the team was submitted, loser's flag is knocked out
// and the next one steps up, same as a classic creature-collector battle.
// Returns a condensed, duel-by-duel log plus the overall winning side.
function simulateBattle(instancesA, instancesB) {
  const teamA = instancesA.map(fighterFromInstance);
  const teamB = instancesB.map(fighterFromInstance);
  let ia = 0, ib = 0;
  const log = [];
  while (ia < teamA.length && ib < teamB.length) {
    const a = teamA[ia], b = teamB[ib];
    const result = simulateDuel(a, b);
    const noteText = result.notes.length ? ` _(${result.notes.join('; ')})_` : '';
    if (result.winner === 'draw') {
      log.push(`🤝 **${a.name}** and **${b.name}** knocked each other out after ${result.turns} turns.${noteText}`);
      ia += 1; ib += 1;
    } else if (result.winner === 'a') {
      log.push(`⚔️ **${a.name}** defeated **${b.name}** after ${result.turns} turns!${noteText}`);
      ib += 1;
    } else {
      log.push(`⚔️ **${b.name}** defeated **${a.name}** after ${result.turns} turns!${noteText}`);
      ia += 1;
    }
  }
  const winnerSide = ia >= teamA.length && ib >= teamB.length ? 'draw' : (ia >= teamA.length ? 'B' : 'A');
  return { log, winnerSide, remainingA: teamA.length - ia, remainingB: teamB.length - ib };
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
  const adminCodes = ADMIN_FLAGS.map((h) => h.code);
  const prismaticCodes = PRISMATIC_FLAGS.map((h) => h.code);
  const historicalCodes = HISTORICAL_FLAGS.map((h) => h.code);
  // Custom flags (`/flagsadmin custom create`) sit in the normal weighted
  // ladder alongside real countries, not the Mythic historical bucket —
  // only the true historical catalog gets that.
  const countryCodes = [...COUNTRIES, ...Object.values(data.flagCustom)]
    .sort((a, b) => countryWeight(a.code) - countryWeight(b.code) || a.name.localeCompare(b.name))
    .map((c) => c.code);
  return [...adminCodes, ...prismaticCodes, ...historicalCodes, ...countryCodes];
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
      const pool = (tmpl.names.length ? tmpl.names.map((n) => findAnyFlagByName(n)).filter(Boolean) : COUNTRIES).filter((c) => !data.flagDisabled?.[c.code]);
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
  // Disabled countries (`/flagsadmin catalog disable`) are dropped from the
  // natural spawn pool entirely — same idea as real Ballsdex's
  // Ball.enabled=false — same as Object.values(data.flagDisabled) being
  // truthy for a code.
  const spawnable = COUNTRIES.filter((c) => !data.flagDisabled?.[c.code]);
  const pool = spawnable.length ? spawnable : COUNTRIES; // never spawn nothing just because every country got disabled
  const entries = pool.map((c) => { const w = Math.pow(countryWeight(c.code), 1 / luck); total += w; return { c, w }; });
  let r = Math.random() * total;
  for (const e of entries) { r -= e.w; if (r <= 0) return e.c; }
  return entries[entries.length - 1].c;
}

// ------------------------------------------------------------
// FlagsDex collection cards — a direct port of real Ballsdex's rendered
// card image (ballsdex/core/image_generator/renderer_default.py): the
// flag artwork framed near the top, the country name as a title, the
// ability name/description, and HP/Attack stats at the bottom. Real
// Ballsdex picks the card's background from the country's "regime", or a
// dedicated background for a special catch — here that becomes: rainbow
// for Prismatic, a gold shimmer for shiny, a themed gradient for event/
// Easter egg catches, sepia for historical, dark red for the Admin Ball,
// and otherwise the catch's rarity tier color (optionally re-tinted by
// an admin's own `/flagsconfig cardcolor`).
function clampByte(n) { return Math.max(0, Math.min(255, Math.round(n))); }
function shadeHex(hex, factor) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = clampByte(((n >> 16) & 255) * factor);
  const g = clampByte(((n >> 8) & 255) * factor);
  const b = clampByte((n & 255) * factor);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}
function cardBackgroundFor(inst, guildId) {
  if (typeof inst.code === 'string' && inst.code.startsWith('admin:')) return ADMIN_TIER.cardBg;
  if (typeof inst.code === 'string' && inst.code.startsWith('prism:')) return 'rainbow';
  if (inst.easterEgg) return ['#2d004d', '#ff6f00'];
  if (inst.special) return ['#5a4600', '#ffd700'];
  if (inst.fromEvent) {
    // A consistent-but-varied hue per event name, so different saved
    // events don't all look identical, while the same event always
    // renders the same way.
    const hue = hashString(`${inst.fromEvent}:cardhue`) % 360;
    return [`hsl(${hue}, 70%, 16%)`, `hsl(${hue}, 70%, 46%)`];
  }
  if (typeof inst.code === 'string' && inst.code.startsWith('hist:')) return HISTORICAL_TIER.cardBg;
  const tier = rarityTierFor(inst.code);
  const custom = guildId ? guildContext.run({ guildId }, () => data.flagConfig?.cardColor) : null;
  if (custom) return [shadeHex(custom, 0.35), shadeHex(custom, 1)];
  return tier.cardBg || ['#2c3e50', '#4a6b8a'];
}
function paintCardBackground(ctx, w, h, bg) {
  if (bg === 'rainbow') {
    // No conic-gradient dependency — a diagonal linear gradient with a
    // full hue sweep reads as "rainbow" just as well for a static image.
    const grad = ctx.createLinearGradient(0, 0, w, h);
    for (let i = 0; i <= 6; i++) grad.addColorStop(i / 6, `hsl(${i * 60}, 85%, 55%)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return;
  }
  const [c1, c2] = Array.isArray(bg) ? bg : ['#2c3e50', '#4a6b8a'];
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, c1);
  grad.addColorStop(1, c2);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}
function wrapCanvasText(ctx, text, maxWidth) {
  const words = text.split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = word; }
    else line = test;
  }
  if (line) lines.push(line);
  return lines;
}
// Builds the full card. Returns null (callers fall back to the plain
// embed) if canvas isn't installed or the flag artwork can't be fetched.
async function renderFlagCard(inst, guildId) {
  if (!canvasLib || !canvasLib.loadImage) return null;
  await ensureCardFont();
  const font = cardFontReady ? CARD_FONT : 'sans-serif';
  try {
    const W = 714, H = 1000;
    const canvas = canvasLib.createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    paintCardBackground(ctx, W, H, cardBackgroundFor(inst, guildId));

    // Artwork frame — roughly where Ballsdex's own COLLECTION_CARD_CORNERS
    // sits, scaled down to this card's smaller canvas.
    const frame = { x: 40, y: 130, w: W - 80, h: 380 };
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(frame.x - 6, frame.y - 6, frame.w + 12, frame.h + 12);
    try {
      const artBuf = await fetchImageBuffer(flagImageUrl(inst.code));
      if (artBuf) {
        const art = await canvasLib.loadImage(artBuf);
        const scale = Math.min(frame.w / art.width, frame.h / art.height);
        const dw = art.width * scale, dh = art.height * scale;
        ctx.drawImage(art, frame.x + (frame.w - dw) / 2, frame.y + (frame.h - dh) / 2, dw, dh);
      }
    } catch {}
    ctx.strokeStyle = 'rgba(255,255,255,0.8)';
    ctx.lineWidth = 4;
    ctx.strokeRect(frame.x - 6, frame.y - 6, frame.w + 12, frame.h + 12);

    // Title
    ctx.textBaseline = 'top';
    ctx.font = `bold 52px ${font}`;
    ctx.lineWidth = 6;
    ctx.strokeStyle = 'rgba(0,0,0,0.9)';
    ctx.fillStyle = '#ffffff';
    const titleLines = wrapCanvasText(ctx, inst.name, W - 60);
    titleLines.slice(0, 2).forEach((line, i) => {
      ctx.strokeText(line, 30, 20 + i * 58);
      ctx.fillText(line, 30, 20 + i * 58);
    });

    // Catch tag (serial + stat bonus), top-right
    ctx.font = `28px ${font}`;
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.strokeText(`#${(inst.serial || 0).toString(16).toUpperCase()}`, W - 30, 25);
    ctx.fillText(`#${(inst.serial || 0).toString(16).toUpperCase()}`, W - 30, 25);
    ctx.textAlign = 'left';

    // Ability
    const ability = abilityForCode(inst.code);
    ctx.font = `bold 34px ${font}`;
    ctx.fillStyle = '#e6e6e6';
    ctx.lineWidth = 3;
    const abilityTitle = `${ability.emoji} Ability: ${ability.name}`;
    ctx.strokeText(abilityTitle, 36, 540);
    ctx.fillText(abilityTitle, 36, 540);
    ctx.font = `24px ${font}`;
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = 2;
    const descLines = wrapCanvasText(ctx, ability.desc, W - 72).slice(0, 3);
    descLines.forEach((line, i) => {
      ctx.strokeText(line, 36, 590 + i * 32);
      ctx.fillText(line, 36, 590 + i * 32);
    });

    // HP / Attack
    const stats = statsForInstance(inst);
    ctx.font = `bold 56px ${font}`;
    ctx.lineWidth = 3;
    ctx.fillStyle = '#ed7365';
    ctx.strokeText(`❤️ ${stats.hp}`, 36, H - 150);
    ctx.fillText(`❤️ ${stats.hp}`, 36, H - 150);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#fcc24c';
    ctx.strokeText(`⚔️ ${stats.atk}`, W - 36, H - 150);
    ctx.fillText(`⚔️ ${stats.atk}`, W - 36, H - 150);
    ctx.textAlign = 'left';

    // Footer — tier + badge, in place of Ballsdex's artist-credit line
    const tier = rarityTierFor(inst.code);
    const badge = inst.code.startsWith?.('admin:') ? 'ADMIN BALL' : inst.code.startsWith?.('prism:') ? 'PRISMATIC' : inst.easterEgg ? 'EASTER EGG' : inst.special ? 'SHINY' : inst.fromEvent ? `${inst.fromEvent.toUpperCase()} EVENT` : inst.code.startsWith?.('hist:') ? 'HISTORICAL' : tier.name.toUpperCase();
    ctx.font = `20px ${font}`;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 2;
    const footer = `${tier.emoji} ${badge} • FlagsDex`;
    ctx.strokeText(footer, 36, H - 48);
    ctx.fillText(footer, 36, H - 48);

    return canvas.toBuffer('image/png');
  } catch (err) { console.error('FlagsDex card render failed:', err.message || err); return null; }
}

// Single "Catch me!" button on every spawn, matching real Ballsdex exactly
// (no separate Hint button in its current UI) — button clicks never need
// the privileged Message Content intent, so this still works even if that
// intent isn't (or can't be) turned on in the Developer Portal. Typing the
// name in chat still works too, as a second path, whenever Message Content
// is enabled.
function flagSpawnButtonsRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('flag_catch_btn').setLabel('Catch me!').setStyle(ButtonStyle.Primary),
  );
}
function buildFlagHint(pending) {
  const letters = pending.name.replace(/[^a-zA-Z]/g, '').length;
  const words = pending.name.trim().split(/\s+/).length;
  return `Starts with **${pending.name.trim()[0].toUpperCase()}**, ${letters} letters${words > 1 ? ` across ${words} words` : ''}.`;
}

// Random spawn announcements — real Ballsdex ships one configurable spawn
// line ("A wild {collectible} appeared!") that admins can expand into a
// weighted random pool via its admin panel; here that pool is just built
// in, so every spawn picks a different flavor line without any setup.
const SPAWN_MESSAGES = [
  '🌍 A wild flag appeared!',
  '🚩 Catch this before someone else does!',
  '👀 Look, a flag spawned — grab it before someone does!',
  '✨ A new flag has appeared, quick!',
  '🏁 A flag just showed up — be the first to catch it!',
  "🎯 Someone's about to snag this one... will it be you?",
  '📢 Heads up — a flag just spawned!',
  '🪧 A flag has appeared out of nowhere!',
  "⚡ Quick, a flag appeared — don't let it get away!",
  '🔎 A flag was spotted nearby!',
  '🌐 A flag has entered the channel!',
  '🏆 First to type its name gets to keep it!',
  "💨 A flag zoomed in — catch it before it's gone!",
  '🎉 A flag showed up! Type its name or hit Catch!',
];
const EASTER_EGG_SPAWN_MESSAGES = [
  '🥚 A secret Easter egg flag appeared!',
  '🥚 Something rare just hatched here — catch it fast!',
  '🥚 An Easter egg flag snuck in, worth double!',
  '🥚 A hidden Easter egg has appeared out of nowhere!',
];
function randomSpawnTitle(isEasterEgg) {
  const pool = isEasterEgg ? EASTER_EGG_SPAWN_MESSAGES : SPAWN_MESSAGES;
  return pool[Math.floor(Math.random() * pool.length)];
}

// Matches real Ballsdex's actual spawn layout: plain message text above a
// plain (un-blurred) image — no colored embed box, no Hint button, no
// pixelation. You either recognize the flag or you don't, same as the
// real game; catching it is just as easy with the "Catch me!" button.
async function spawnFlag(guild, channelId, forcedCountry, forcedSpecial, isEasterEgg) {
  const channel = guild.channels.cache.get(channelId);
  if (!channel?.isTextBased?.()) return;
  const country = forcedCountry || pickRandomCountry();
  const special = forcedSpecial ?? Math.random() < 0.02;
  const tipLine = data.flagConfig.tips ? 'Type the **country name** here, or hit **Catch me!** below, to catch it!' : 'Type its name, or hit **Catch me!**, to catch it!';
  let eventLine = '';
  if (country.fromEvent) {
    const tmpl = data.flagEvents[country.fromEvent];
    // Always say the event's phrase, even when the admin never set a custom
    // one — falls back to a generic line instead of silently dropping it.
    const phrase = tmpl?.flavor || `A special **${country.fromEvent}** catch!`;
    eventLine = `\n📅 Part of the **${country.fromEvent}** event — worth more! _${phrase}_`;
  }
  if (isEasterEgg) eventLine += '\n🥚 A secret **Easter egg** flag — worth double!';
  const content = `${randomSpawnTitle(isEasterEgg)}\n${tipLine}${eventLine}`;
  // Attach the flag image as a file instead of posting its raw URL as text —
  // same inline-image result, but no visible link under the message.
  const imgBuf = await fetchImageBuffer(flagImageUrl(country.code));
  const files = imgBuf ? [new AttachmentBuilder(imgBuf, { name: 'flag.png' })] : [];
  const msg = await channel.send({ content, files, components: [flagSpawnButtonsRow()], allowedMentions: { parse: [] } }).catch(() => null);
  if (!msg) return;
  getFlagRuntime(guild.id).pendingByMessage.set(msg.id, { code: country.code, name: country.name, special, fromEvent: country.fromEvent || null, easterEgg: !!isEasterEgg, messageId: msg.id, channelId, spawnedAt: Date.now() });
}

// Core catch logic, shared by both catch paths (typing the name in chat, or
// the Catch button's modal). Returns null if the flag was already caught
// (e.g. someone else beat them to it between opening the modal and
// submitting it) so each caller can report that instead of double-awarding.
// `member` is the catcher's GuildMember — needed to enforce the Admin Ball's
// admin-only claim restriction; a non-admin's attempt is rejected WITHOUT
// consuming the pending flag, so an admin can still come along and claim it.
async function finalizeCatch(guildId, user, pending, member) {
  const runtime = getFlagRuntime(guildId);
  if (runtime.pendingByMessage.get(pending.messageId) !== pending) return null; // already caught — avoid a double-catch race
  if (pending.code.startsWith('admin:') && !hasFlagAdmin(member)) return { denied: true };
  runtime.pendingByMessage.delete(pending.messageId);
  const uid = user.id;
  const list = (data.flagCollections[uid] ??= []);
  const alreadyOwned = list.some((i) => i.name === pending.name);
  data.flagCatchSeq = (data.flagCatchSeq || 0) + 1;
  const instance = {
    id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, code: pending.code, name: pending.name, special: pending.special,
    fromEvent: pending.fromEvent || null, easterEgg: pending.easterEgg || false, serial: data.flagCatchSeq,
    attackBonus: rollStatBonus(), healthBonus: rollStatBonus(), caughtAt: Date.now(), favorite: false,
  };
  list.push(instance);
  const newlyUnlocked = checkAchievements(uid);
  saveData(data);
  const tier = rarityTierFor(instance.code);
  const value = flagValue(instance);
  const tmpl = instance.fromEvent ? data.flagEvents[instance.fromEvent] : null;
  const lines = [catchTag(instance)];
  // The generic "Added to their collection." line only makes sense for a
  // plain, new, non-event catch — an event/Easter catch gets its own line
  // below instead, a shiny always gets called out, and a straight duplicate
  // (they already own this country) doesn't need either line at all.
  if (pending.special) lines.push('A **shiny** catch — lucky!');
  else if (!instance.fromEvent && !instance.easterEgg && !alreadyOwned) lines.push('Added to their collection.');
  lines.push(`${tier.emoji} **${tier.name}** — worth **${value}**.`);
  if (instance.fromEvent) {
    // Always say the event's phrase, same fallback as the spawn message.
    const phrase = tmpl?.flavor || `A special **${instance.fromEvent}** catch!`;
    lines.push(`📅 From the **${instance.fromEvent}** event! _${phrase}_`);
  }
  if (instance.easterEgg) lines.push('🥚 A secret **Easter egg** catch — worth double!');
  const title = `${pending.special ? '✨ ' : ''}${pending.easterEgg ? '🥚 ' : ''}${user.username} caught ${pending.name}!`;
  // Plain text only — the rendered collection card is deliberately NOT sent
  // here. It's only shown on request via /flags info or /flagsadmin info,
  // so a catch doesn't blast the full card to everyone in the channel.
  return { content: `**${title}**\n${lines.join('\n')}`, newlyUnlocked };
}

async function catchFlag(message, pending) {
  const result = await finalizeCatch(message.guild.id, message.author, pending, message.member);
  if (!result) return;
  if (result.denied) { await message.reply({ content: '🛡️ Only admins can claim the Admin Ball.', allowedMentions: { repliedUser: false } }).catch(() => {}); return; }
  const payload = { content: result.content, allowedMentions: { repliedUser: false, parse: [] } };
  await message.reply(payload).catch(() => message.channel.send(payload).catch(() => {}));
  if (result.newlyUnlocked.length) await message.channel.send({ content: achievementUnlockText(message.author, result.newlyUnlocked) }).catch(() => {});
}

async function catchFlagFromInteraction(submitted, pending) {
  const result = await finalizeCatch(submitted.guild.id, submitted.user, pending, submitted.member);
  if (!result) { await submitted.reply({ content: 'Too slow — someone already caught that one.', ephemeral: true }).catch(() => {}); return; }
  if (result.denied) { await submitted.reply({ content: '🛡️ Only admins can claim the Admin Ball.', ephemeral: true }).catch(() => {}); return; }
  await submitted.reply({ content: result.content, allowedMentions: { parse: [] } }).catch(() => {});
  if (result.newlyUnlocked.length) await submitted.followUp({ content: achievementUnlockText(submitted.user, result.newlyUnlocked) }).catch(() => {});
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

// Events are global now (one run, visible in every server at once), so
// "event ended" has to reach every server that's set up a spawn channel,
// not just whichever one happened to notice the expiry first. Loops each
// guild under its own guildContext so data.flagConfig (still per-guild)
// resolves correctly for each one.
function broadcastToAllConfiguredChannels(text) {
  for (const guild of client.guilds.cache.values()) {
    guildContext.run({ guildId: guild.id }, () => {
      const channelId = data.flagConfig?.channelId;
      if (!channelId) return;
      const channel = guild.channels.cache.get(channelId);
      if (channel?.isTextBased?.()) channel.send(text).catch(() => {});
    });
  }
}
// Ends the currently-running event (if any) and files it into
// flagEventHistory so it's easy to find and start again later — the
// template itself (data.flagEvents[name]) is never touched here, so it
// stays reusable regardless of why this run ended. Called both when an
// admin runs `/flagsadmin event stop` and when a timed event's `until`
// is reached on its own (an indefinite event, `until: null`, only ever
// ends this way via the manual stop). Events are global, so this takes no
// guild anymore — it announces to every server that has a spawn channel set.
function endActiveEvent(reason) {
  const active = data.flagActiveEvent;
  if (!active) return;
  const history = (data.flagEventHistory ??= []);
  history.unshift({ name: active.name, startedAt: active.startedAt, endedAt: Date.now() });
  if (history.length > 20) history.length = 20;
  data.flagActiveEvent = null;
  saveData(data);
  if (reason === 'expired') {
    broadcastToAllConfiguredChannels(`⏳ The **${active.name}** event has ended. Check \`/flagsadmin event history\` to start it again whenever you want.`);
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
        if (active && active.until !== null && active.until <= Date.now()) endActiveEvent('expired');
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

function flagInstanceLabel(inst) {
  const num = inst.serial ? `#${inst.serial.toString(16).toUpperCase()}` : `#${inst.id.slice(-5)}`;
  return `${inst.special ? '✨ ' : ''}${inst.easterEgg ? '🥚 ' : ''}${inst.name} (${num})`;
}
function findAnyFlagByName(name) {
  return COUNTRIES.find((c) => c.name === name)
    || HISTORICAL_FLAGS.find((c) => c.name === name)
    || PRISMATIC_FLAGS.find((c) => c.name === name)
    || ADMIN_FLAGS.find((c) => c.name === name)
    || Object.values(data.flagCustom).find((c) => c.name === name)
    || null;
}
// Reverse of findAnyFlagByName — the display name for any flag code, used
// by the rarity ranking list below.
function nameForCode(code) {
  if (typeof code === 'string' && code.startsWith('admin:')) return ADMIN_FLAGS.find((c) => c.code === code)?.name || code;
  if (typeof code === 'string' && code.startsWith('prism:')) return PRISMATIC_FLAGS.find((c) => c.code === code)?.name || code;
  if (typeof code === 'string' && code.startsWith('hist:')) return HISTORICAL_FLAGS.find((c) => c.code === code)?.name || code;
  if (typeof code === 'string' && code.startsWith('custom:')) return data.flagCustom[code]?.name || code;
  return COUNTRIES.find((c) => c.code === code)?.name || code;
}
// Flat, no-embed-box trade view — matches real Ballsdex's TradeMenu, which
// is built entirely out of plain markdown TextDisplay sections, not a
// colored embed.
function tradeMessageContent(session, footer, lead) {
  const sideText = (items) => (items.length ? items.map((i) => `${i.special ? '✨ ' : ''}${i.name}`).join('\n') : '_nothing yet_');
  return [
    lead || null,
    '## 🔄 Flag Trade',
    `### <@${session.userA}>'s proposal${session.lockedA ? ' ✅ locked in' : ''}`,
    sideText(session.itemsA),
    `### <@${session.userB}>'s proposal${session.lockedB ? ' ✅ locked in' : ''}`,
    sideText(session.itemsB),
    footer ? `-# ${footer}` : null,
  ].filter(Boolean).join('\n');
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
    if (msg) await msg.edit({ content: tradeMessageContent(session, extra?.footer), embeds: [], components: extra?.done ? [] : [tradeButtonsRow()] });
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

// Computes achievement-relevant stats straight from explicit store objects
// (never the ALS data.* accessors — this gets called both from one-shot
// interaction handlers AND from the /trade lock-in collector, which runs
// outside guildContext.run(), so it must only ever touch stores that have
// already been resolved explicitly by the caller). Collections and given-
// count are global (follow the person everywhere); trade history stays
// per-guild (trades happen in one server's context), hence two stores.
function computeFlagStats(guildStore, globalStore, userId) {
  const list = globalStore.flagCollections[userId] || [];
  const counts = {};
  for (const inst of list) counts[inst.name] = (counts[inst.name] || 0) + 1;
  return {
    total: list.length,
    unique: Object.keys(counts).length,
    shiny: list.filter((i) => i.special).length,
    historical: list.filter((i) => String(i.code).startsWith('hist:')).length,
    trades: (guildStore.flagTradeHistory[userId] || []).length,
    maxDupe: Object.values(counts).reduce((m, c) => Math.max(m, c), 0),
    given: (globalStore.flagGivenCount && globalStore.flagGivenCount[userId]) || 0,
  };
}
// Returns the achievements newly unlocked this call (and persists them into
// the global store). Caller decides whether/how to announce them.
function checkAchievementsForStore(guildStore, globalStore, userId) {
  const stats = computeFlagStats(guildStore, globalStore, userId);
  const unlocked = (globalStore.flagAchievements[userId] ??= []);
  const newly = [];
  for (const ach of ACHIEVEMENTS) {
    if (!unlocked.includes(ach.id) && ach.check(stats)) { unlocked.push(ach.id); newly.push(ach); }
  }
  return newly;
}
// Convenience wrapper for one-shot interaction/message handlers that are
// still inside guildContext.run() — resolves the current guild's store via
// the same ALS context the data.* accessors use. data.global is a single
// shared object regardless of guild, so it needs no ALS resolution at all.
function checkAchievements(userId) {
  const store = (data.guilds[currentGuildId()] ??= newGuildStore());
  return checkAchievementsForStore(store, data.global, userId);
}
function achievementUnlockText(user, newly) {
  return `## 🏆 Achievement Unlocked!\n${newly.map((a) => `${a.emoji} **${a.name}** — ${a.desc}`).join('\n')}\n-# ${user.username}`;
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
        // Prismatic catalog, the Admin Ball, and any custom flags —
        // everyone else only ever deals in real countries.
        const pool = interaction.commandName === 'flagsadmin'
          ? [...COUNTRIES, ...HISTORICAL_FLAGS.map((h) => ({ name: `🏺 ${h.name}` })), ...PRISMATIC_FLAGS.map((h) => ({ name: `🌈 ${h.name}` })), ...ADMIN_FLAGS.map((h) => ({ name: `🛡️ ${h.name}` })), ...Object.values(data.flagCustom).map((c) => ({ name: `🎨 ${c.name}` }))]
          : COUNTRIES;
        await interaction.respond(pool.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 25).map((c) => ({ name: c.name, value: c.name.replace('🏺 ', '').replace('🌈 ', '').replace('🛡️ ', '').replace('🎨 ', '') })));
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
      if (focused.name.startsWith('flag') && interaction.commandName === 'battle') {
        const q = focused.value.toLowerCase();
        const pool = data.flagCollections[interaction.user.id] || [];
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
      if (id.startsWith('battle_accept:') || id.startsWith('battle_decline:')) {
        const key = id.slice(id.indexOf(':') + 1);
        const session = activeBattles.get(key);
        if (!session || session.status !== 'pending') { await interaction.reply({ content: 'This challenge is no longer active.', ephemeral: true }); return; }
        if (interaction.user.id !== session.b.id) { await interaction.reply({ content: 'Only the challenged player can respond to this.', ephemeral: true }); return; }
        if (id.startsWith('battle_decline:')) {
          activeBattles.delete(key);
          await interaction.update({ content: `❌ <@${session.b.id}> declined the battle challenge.`, embeds: [], components: [] }).catch(() => {});
          return;
        }
        session.status = 'accepted';
        await interaction.update({ content: `⚔️ Battle accepted! Both <@${session.a.id}> and <@${session.b.id}>, run \`/battle team\` to pick your lineup (1-7 flags) — you have 3 minutes.`, embeds: [], components: [] }).catch(() => {});
        setTimeout(() => {
          const s = activeBattles.get(key);
          if (s && s.status === 'accepted') {
            activeBattles.delete(key);
            const ch = client.channels.cache.get(s.channelId);
            if (ch?.isTextBased?.()) ch.send(`⌛ The battle between <@${s.a.id}> and <@${s.b.id}> timed out — not both teams were submitted in time.`).catch(() => {});
          }
        }, 180000);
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
          '/battle challenge/team/cancel (battle another player with\n' +
          '            up to 7 of your flags each — their HP/Attack and\n' +
          '            special ability actually matter in the fight)\n' +
          '/vc join/say/leave (join a voice channel and speak out loud\n' +
          '            using text-to-speech)\n' +
          '/collector settings/info, /collector friend, /collector block\n' +
          '/flagsconfig (admins: set up the FlagsDex spawn channel,\n' +
          '            tips, lockdown, and cardcolor for a custom\n' +
          '            collection-card accent color)\n' +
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
          '/flagsadmin admins add/remove/list (grant/revoke bot-admin\n' +
          '            access to /flagsadmin & /flagsconfig for anyone,\n' +
          '            even without real Discord Administrator permission)\n' +
          '/flagsadmin catalog disable/enable/block-trade/allow-trade/list\n' +
          '            (bot-wide: stop a country spawning and drop it from\n' +
          '            completion totals, or just block it from trading)\n' +
          '/flagsdex about/achievements/rarities/ranking (how it\n' +
          '            works, unlockables, rarity tiers, and the full\n' +
          '            flag-by-flag ranking from rarest to most common)\n' +
          '🌈 Prismatic flags (3 of them) can spawn naturally at an\n' +
          '            astronomically low rate, and 🥚 Easter egg flags\n' +
          '            show up on their own every couple of hours — both\n' +
          '            worth extra. Every flag has its own special ability,\n' +
          '            and /flags info is now public for everyone to see.\n' +
          '🛡️ The Admin Ball (99,999 HP/Attack) is the strongest flag in\n' +
          '            the game — admin-only to spawn/give AND to claim.\n' +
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
        // Paginated, browsable list with Prev/Next buttons — same idea as
        // real Ballsdex's `/balls list` menu, instead of silently truncating
        // at 60 entries with a "...and N more" the person can't actually see.
        const PAGE_SIZE = 20;
        const pages = [];
        for (let i = 0; i < lines.length; i += PAGE_SIZE) pages.push(lines.slice(i, i + PAGE_SIZE));
        const title = `## 🌍 ${targetUser.username}'s Flags (${list.length} total, ${Object.keys(grouped).length} unique)`;
        // Flat, plain-text pages — matches real Ballsdex's `/balls list`,
        // which is a markdown TextDisplay list, not a colored embed box.
        const pageContent = (p) => [title, pages[p].join('\n'), pages.length > 1 ? `-# Page ${p + 1}/${pages.length}` : null].filter(Boolean).join('\n');
        if (pages.length <= 1) { await interaction.reply({ content: pageContent(0) }); return; }
        let page = 0;
        const navRow = (p) => new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('ja_flaglist_prev').setLabel('◀ Prev').setStyle(ButtonStyle.Secondary).setDisabled(p === 0),
          new ButtonBuilder().setCustomId('ja_flaglist_next').setLabel('Next ▶').setStyle(ButtonStyle.Secondary).setDisabled(p === pages.length - 1),
        );
        const reply = await interaction.reply({ content: pageContent(page), components: [navRow(page)], fetchReply: true });
        const collector = reply.createMessageComponentCollector({ time: 5 * 60 * 1000 });
        collector.on('collect', (btn) => {
          (async () => {
            try {
              if (btn.user.id !== interaction.user.id) { await btn.reply({ content: "This isn't your list — run `/flags list` yourself to browse it.", ephemeral: true }).catch(() => {}); return; }
              if (btn.customId === 'ja_flaglist_prev') page = Math.max(0, page - 1);
              else if (btn.customId === 'ja_flaglist_next') page = Math.min(pages.length - 1, page + 1);
              await btn.update({ content: pageContent(page), components: [navRow(page)] }).catch(() => {});
            } catch (err) { console.error('Flags list paginator error:', err); }
          })();
        });
        collector.on('end', () => { reply.edit({ components: [] }).catch(() => {}); });
        return;
      }

      if (sub === 'info') {
        const flagId = interaction.options.getString('flag');
        const list = data.flagCollections[interaction.user.id] || [];
        const inst = list.find((i) => i.id === flagId);
        if (!inst) { await interaction.reply({ content: "Couldn't find that flag in your collection.", ephemeral: true }); return; }
        const tier = rarityTierFor(inst.code);
        const { rank, total } = tierRankFor(inst.code);
        // Matches real Ballsdex's `/balls info` — shows the rendered
        // collection card itself, falling back to the old text embed if
        // canvas isn't installed or the render fails.
        const cardBuf = await renderFlagCard(inst, interaction.guild.id);
        if (cardBuf) {
          await interaction.reply({ content: `**T${rank}/T${total}** • Caught <t:${Math.floor(inst.caughtAt / 1000)}:R>${inst.favorite ? ' • ⭐ Favorite' : ''}`, files: [new AttachmentBuilder(cardBuf, { name: 'card.png' })] });
          return;
        }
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
            { name: 'Catch #', value: catchTag(inst), inline: true },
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
        await interaction.reply({ content: `## ${inst.special ? '✨ ' : ''}Last catch: ${inst.name}\nCaught <t:${Math.floor(inst.caughtAt / 1000)}:R> by **${targetUser.username}**` });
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
        if (lockedInstanceIds.has(flagId)) { await interaction.reply({ content: "That flag is currently offered in a trade — cancel the trade first.", ephemeral: true }); return; }
        const [inst] = list.splice(idx, 1);
        (data.flagCollections[target.id] ??= []).push(inst);
        data.flagGivenCount[interaction.user.id] = (data.flagGivenCount[interaction.user.id] || 0) + 1;
        const newlyGiver = checkAchievements(interaction.user.id);
        const newlyReceiver = checkAchievements(target.id);
        saveData(data);
        await interaction.reply({ content: `✅ Gave **${inst.name}** (#${inst.id.slice(-5)}) to **${target.username}**.`, allowedMentions: { parse: [] } });
        if (newlyGiver.length) await interaction.followUp({ content: achievementUnlockText(interaction.user, newlyGiver) }).catch(() => {});
        if (newlyReceiver.length) await interaction.followUp({ content: `<@${target.id}>\n${achievementUnlockText(target, newlyReceiver)}`, allowedMentions: { users: [target.id] } }).catch(() => {});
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
        const content = ['## 📑 Your duplicates', dupes.map(([cname, insts]) => `**${cname}** ×${insts.length}`).join('\n')].join('\n');
        await interaction.reply({ content, ephemeral: true });
        return;
      }

      if (sub === 'compare') {
        const target = interaction.options.getUser('user');
        const mine = new Set((data.flagCollections[interaction.user.id] || []).map((i) => i.name));
        const theirs = new Set((data.flagCollections[target.id] || []).map((i) => i.name));
        const onlyMine = [...mine].filter((n) => !theirs.has(n));
        const onlyTheirs = [...theirs].filter((n) => !mine.has(n));
        const shared = [...mine].filter((n) => theirs.has(n));
        const content = [
          `## 🔍 ${interaction.user.username} vs ${target.username}`,
          `### Only ${interaction.user.username} has (${onlyMine.length})`,
          onlyMine.slice(0, 20).join(', ') || '_none_',
          `### Only ${target.username} has (${onlyTheirs.length})`,
          onlyTheirs.slice(0, 20).join(', ') || '_none_',
          `### Both have (${shared.length})`,
          `${shared.length} countries in common`,
        ].join('\n');
        await interaction.reply({ content });
        return;
      }

      if (sub === 'collection') {
        if (!canView(targetUser.id)) { await interaction.reply({ content: `🔒 **${targetUser.username}**'s collection is private.`, ephemeral: true }); return; }
        const list = data.flagCollections[targetUser.id] || [];
        const unique = new Set(list.map((i) => i.name));
        const totalCatchable = COUNTRIES.filter((c) => !data.flagDisabled?.[c.code]).length;
        const pct = totalCatchable ? Math.round((unique.size / totalCatchable) * 100) : 0;
        const totalWorth = list.reduce((sum, i) => sum + flagValue(i), 0);
        const content = [
          `## 📊 ${targetUser.username}'s FlagsDex progress`,
          `**${unique.size} / ${totalCatchable}** countries (${pct}%)`,
          `${list.length} flags caught in total, ${list.filter((i) => i.special).length} shiny, ${list.filter((i) => i.fromEvent).length} from events.`,
          `💰 Total worth: **${totalWorth}**`,
        ].join('\n');
        await interaction.reply({ content });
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
        data.flagCatchSeq = (data.flagCatchSeq || 0) + 1;
        const instance = {
          id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, code: rewardCountry.code, name: rewardCountry.name, special, fromEvent,
          serial: data.flagCatchSeq, attackBonus: rollStatBonus(), healthBonus: rollStatBonus(), caughtAt: Date.now(), favorite: false,
        };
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
        if (newlyUnlocked.length) await interaction.followUp({ content: achievementUnlockText(interaction.user, newlyUnlocked) }).catch(() => {});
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
        const reply = await interaction.reply({ content: tradeMessageContent(session, null, `Trade started between <@${interaction.user.id}> and <@${target.id}>! Use \`/trade add\` to offer flags, then both lock in.`), components: [tradeButtonsRow()], fetchReply: true, allowedMentions: { parse: [] } });
        session.messageId = reply.id;

        const collector = reply.createMessageComponentCollector({ time: 10 * 60 * 1000 });
        collector.on('collect', (btn) => {
          (async () => {
            try {
              const s = activeTrades.get(key);
              if (!s) { await btn.reply({ content: 'This trade has ended.', ephemeral: true }).catch(() => {}); return; }
              if (btn.user.id !== s.userA && btn.user.id !== s.userB) { await btn.reply({ content: "This isn't your trade.", ephemeral: true }).catch(() => {}); return; }
              if (btn.customId === 'ja_trade_cancel') {
                unlockSessionItems(s);
                activeTrades.delete(key);
                await btn.update({ content: tradeMessageContent(s, `Cancelled by ${btn.user.username}`), embeds: [], components: [] }).catch(() => {});
                collector.stop();
                return;
              }
              if (btn.customId === 'ja_trade_lock') {
                if (btn.user.id === s.userA) s.lockedA = true; else s.lockedB = true;
                if (s.lockedA && s.lockedB) {
                  // Finalize directly against the raw stores — this
                  // collector callback runs outside handleInteraction's
                  // guildContext.run() wrapper (discord.js's own internal
                  // 'interactionCreate' listener invokes it fresh, not as a
                  // continuation of the original /trade start call), so the
                  // ALS-backed data.* accessors would resolve against
                  // '__global__' here instead of this guild. Collections
                  // are global now, so they need no guild resolution at
                  // all — only trade history (still per-guild) does.
                  const store = (data.guilds[s.guildId] ??= newGuildStore());
                  const listA = (data.global.flagCollections[s.userA] ??= []);
                  const listB = (data.global.flagCollections[s.userB] ??= []);
                  for (const inst of s.itemsA) { const i = listA.findIndex((x) => x.id === inst.id); if (i !== -1) listA.splice(i, 1); }
                  for (const inst of s.itemsB) { const i = listB.findIndex((x) => x.id === inst.id); if (i !== -1) listB.splice(i, 1); }
                  // Mark both sides as having changed hands via trade — same idea
                  // as real Ballsdex's trade_player field — so /collector info's
                  // "self-caught" count stays accurate after a trade.
                  for (const inst of s.itemsA) inst.fromTrade = true;
                  for (const inst of s.itemsB) inst.fromTrade = true;
                  listA.push(...s.itemsB);
                  listB.push(...s.itemsA);
                  recordTradeHistory(s.guildId, s.userA, s.userB, s.itemsA.map((i) => i.name), s.itemsB.map((i) => i.name));
                  recordTradeHistory(s.guildId, s.userB, s.userA, s.itemsB.map((i) => i.name), s.itemsA.map((i) => i.name));
                  const newlyA = checkAchievementsForStore(store, data.global, s.userA);
                  const newlyB = checkAchievementsForStore(store, data.global, s.userB);
                  saveData(data);
                  unlockSessionItems(s);
                  activeTrades.delete(key);
                  await btn.update({ content: tradeMessageContent(s, '✅ Trade complete!'), embeds: [], components: [] }).catch(() => {});
                  if (newlyA.length) await btn.followUp({ content: `<@${s.userA}>\n${achievementUnlockText({ username: btn.guild.members.cache.get(s.userA)?.user?.username || 'Trader' }, newlyA)}`, allowedMentions: { users: [s.userA] } }).catch(() => {});
                  if (newlyB.length) await btn.followUp({ content: `<@${s.userB}>\n${achievementUnlockText({ username: btn.guild.members.cache.get(s.userB)?.user?.username || 'Trader' }, newlyB)}`, allowedMentions: { users: [s.userB] } }).catch(() => {});
                  collector.stop();
                  return;
                }
                await btn.update({ content: tradeMessageContent(s), embeds: [], components: [tradeButtonsRow()] }).catch(() => {});
              }
            } catch (err) { console.error('Trade collector error:', err); }
          })();
        });
        collector.on('end', () => { if (activeTrades.get(key) === session) { unlockSessionItems(session); activeTrades.delete(key); } });
        return;
      }

      const key = findActiveTradeKeyForUser(guild.id, interaction.user.id);

      if (sub === 'cancel') {
        if (!key) { await interaction.reply({ content: "You're not in a trade.", ephemeral: true }); return; }
        const session = activeTrades.get(key);
        if (session) unlockSessionItems(session);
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
          if (lockedInstanceIds.has(flagId)) { await interaction.reply({ content: "That flag is already locked in another trade — cancel that one first if you want to offer it here instead.", ephemeral: true }); return; }
          if (data.flagNoTrade?.[inst.code]) { await interaction.reply({ content: `**${inst.name}** has been blocked from trading by an admin.`, ephemeral: true }); return; }
          items.push(inst);
          lockedInstanceIds.add(flagId);
        } else {
          const idx = items.findIndex((i) => i.id === flagId);
          if (idx === -1) { await interaction.reply({ content: "That flag isn't in the trade.", ephemeral: true }); return; }
          items.splice(idx, 1);
          lockedInstanceIds.delete(flagId);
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

    if (name === 'battle') {
      if (sub === 'challenge') {
        const opponent = interaction.options.getUser('opponent');
        if (opponent.bot) { await interaction.reply({ content: "You can't battle a bot.", ephemeral: true }); return; }
        if (opponent.id === interaction.user.id) { await interaction.reply({ content: "You can't battle yourself.", ephemeral: true }); return; }
        if (!(data.flagCollections[interaction.user.id] || []).length) { await interaction.reply({ content: "You don't have any caught flags to battle with yet.", ephemeral: true }); return; }
        if (!(data.flagCollections[opponent.id] || []).length) { await interaction.reply({ content: `**${opponent.username}** doesn't have any caught flags yet.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
        const key = battleKey(interaction.guild.id, interaction.user.id, opponent.id);
        if (activeBattles.has(key)) { await interaction.reply({ content: 'There\'s already a pending or in-progress battle between you two.', ephemeral: true }); return; }
        const session = {
          key, guildId: interaction.guild.id, channelId: interaction.channelId, status: 'pending', createdAt: Date.now(),
          a: { id: interaction.user.id, username: interaction.user.username, team: null },
          b: { id: opponent.id, username: opponent.username, team: null },
        };
        activeBattles.set(key, session);
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`battle_accept:${key}`).setLabel('Accept').setEmoji('⚔️').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`battle_decline:${key}`).setLabel('Decline').setStyle(ButtonStyle.Danger),
        );
        const embed = new EmbedBuilder().setTitle('⚔️ Battle challenge!').setColor(0xe67e22)
          .setDescription(`<@${interaction.user.id}> has challenged <@${opponent.id}> to a flag battle!\n\n<@${opponent.id}>, click **Accept** below. Once accepted, both of you run \`/battle team\` to pick up to 7 flags each (in the order you want them to fight).`);
        await interaction.reply({ embeds: [embed], components: [row], allowedMentions: { users: [opponent.id] } });
        setTimeout(() => { if (activeBattles.get(key) === session && session.status === 'pending') activeBattles.delete(key); }, 120000);
        return;
      }
      if (sub === 'cancel') {
        const found = [...activeBattles.entries()].find(([, s]) => s.guildId === interaction.guild.id && (s.a.id === interaction.user.id || s.b.id === interaction.user.id));
        if (!found) { await interaction.reply({ content: "You don't have a pending or in-progress battle.", ephemeral: true }); return; }
        activeBattles.delete(found[0]);
        const s = found[1];
        const otherId = s.a.id === interaction.user.id ? s.b.id : s.a.id;
        await interaction.reply({ content: `✅ Battle with <@${otherId}> cancelled.`, allowedMentions: { parse: [] } });
        return;
      }
      if (sub === 'team') {
        const session = [...activeBattles.values()].find((s) => s.guildId === interaction.guild.id && s.status === 'accepted' && (s.a.id === interaction.user.id || s.b.id === interaction.user.id));
        if (!session) { await interaction.reply({ content: "You don't have an accepted battle waiting on your team right now — challenge someone with `/battle challenge` first.", ephemeral: true }); return; }
        const side = session.a.id === interaction.user.id ? 'a' : 'b';
        if (session[side].team) { await interaction.reply({ content: 'You already locked in your team for this battle.', ephemeral: true }); return; }
        const ids = [1, 2, 3, 4, 5, 6, 7].map((n) => interaction.options.getString(`flag${n}`)).filter(Boolean);
        const uniqueIds = new Set(ids);
        if (uniqueIds.size !== ids.length) { await interaction.reply({ content: "You picked the same flag twice — pick 7 different ones from your collection.", ephemeral: true }); return; }
        const pool = data.flagCollections[interaction.user.id] || [];
        const team = [];
        for (const flagId of ids) {
          const inst = pool.find((i) => i.id === flagId);
          if (!inst) { await interaction.reply({ content: "One of those flags isn't in your collection anymore — try again.", ephemeral: true }); return; }
          team.push(inst);
        }
        session[side].team = team;
        await interaction.reply({ content: `✅ Your lineup of **${team.length}** flag(s) is locked in: ${team.map((i) => flagInstanceLabel(i)).join(', ')}`, ephemeral: true, allowedMentions: { parse: [] } });
        if (session.a.team && session.b.team) {
          session.status = 'done';
          activeBattles.delete(session.key);
          const result = simulateBattle(session.a.team, session.b.team);
          const lines = result.log.slice(0, 20);
          const winnerText = result.winnerSide === 'draw'
            ? "🤝 It's a **draw** — both teams were wiped out!"
            : result.winnerSide === 'A'
              ? `🏆 **${session.a.username}** wins, with **${result.remainingA}** flag(s) still standing!`
              : `🏆 **${session.b.username}** wins, with **${result.remainingB}** flag(s) still standing!`;
          const embed = new EmbedBuilder().setTitle(`⚔️ Battle: ${session.a.username} vs ${session.b.username}`).setColor(0xe67e22)
            .setDescription(`${lines.join('\n')}\n\n${winnerText}`);
          const channel = interaction.guild.channels.cache.get(session.channelId);
          if (channel?.isTextBased?.()) await channel.send({ content: `<@${session.a.id}> <@${session.b.id}>`, embeds: [embed], allowedMentions: { users: [session.a.id, session.b.id] } }).catch(() => {});
          else await interaction.followUp({ embeds: [embed] }).catch(() => {});
        }
        return;
      }
    }

    if (name === 'vc') {
      const noVoiceMsg = "🟥 Voice isn't set up on this bot yet — it needs the `@discordjs/voice`, `libsodium-wrappers`, `opusscript`, and `ffmpeg-static` npm packages installed (see the comment above `voiceLib` in bot.js).";
      if (sub === 'join') {
        if (!voiceLib) { await interaction.reply({ content: noVoiceMsg, ephemeral: true }); return; }
        const target = interaction.options.getChannel('channel') || interaction.member.voice?.channel;
        if (!target || target.type !== ChannelType.GuildVoice) { await interaction.reply({ content: 'Join a voice channel first, or pass one with `channel:`.', ephemeral: true }); return; }
        const perms = target.permissionsFor(interaction.guild.members.me);
        if (!perms?.has(PermissionsBitField.Flags.Connect) || !perms?.has(PermissionsBitField.Flags.Speak)) { await interaction.reply({ content: "🟥 I don't have permission to connect/speak in that channel.", ephemeral: true }); return; }
        await interaction.deferReply();
        try {
          await joinVc(target);
          await interaction.editReply(`✅ Joined **${target.name}**! Use \`/vc say\` to have me speak.`);
        } catch (err) {
          console.error('VC join error:', err);
          await interaction.editReply(`🟥 Failed to join that voice channel: \`${String(err?.message || err).slice(0, 300)}\``);
        }
        return;
      }
      if (sub === 'leave') {
        const entry = voiceConnections.get(interaction.guild.id);
        if (!entry) { await interaction.reply({ content: "I'm not in a voice channel here.", ephemeral: true }); return; }
        entry.connection.destroy();
        voiceConnections.delete(interaction.guild.id);
        await interaction.reply('👋 Left the voice channel.');
        return;
      }
      if (sub === 'say') {
        if (!voiceLib) { await interaction.reply({ content: noVoiceMsg, ephemeral: true }); return; }
        const text = interaction.options.getString('text');
        let entry = voiceConnections.get(interaction.guild.id);
        if (!entry) {
          const target = interaction.member.voice?.channel;
          if (!target) { await interaction.reply({ content: "I'm not in a voice channel — join one yourself so I can hop in, or run `/vc join` first.", ephemeral: true }); return; }
          const perms = target.permissionsFor(interaction.guild.members.me);
          if (!perms?.has(PermissionsBitField.Flags.Connect) || !perms?.has(PermissionsBitField.Flags.Speak)) { await interaction.reply({ content: "🟥 I don't have permission to connect/speak in that channel.", ephemeral: true }); return; }
          await interaction.deferReply();
          try { entry = await joinVc(target); } catch (err) { console.error('VC join error:', err); await interaction.editReply(`🟥 Failed to join your voice channel: \`${String(err?.message || err).slice(0, 300)}\``); return; }
          await interaction.editReply(`🔊 Joined **${target.name}** — speaking now...`);
        } else {
          const chName = interaction.guild.channels.cache.get(entry.connection.joinConfig.channelId)?.name || 'voice chat';
          await interaction.reply(`🔊 Speaking in **${chName}**...`);
        }
        enqueueSpeech(interaction.guild, text).catch((err) => console.error('TTS error:', err));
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
        // Modeled on real Ballsdex's `/player info` — completion %,
        // owned/self-caught/special breakdown, trade stats alongside the
        // existing privacy/friends/blocked fields.
        const list = data.flagCollections[interaction.user.id] || [];
        const unique = new Set(list.map((i) => i.name)).size;
        const friends = data.flagFriends[interaction.user.id] || [];
        const blocked = data.flagBlocked[interaction.user.id] || [];
        // Disabled countries don't count toward completion — same idea as
        // Ballsdex's enabled_objects manager excluding them from the total.
        const totalCatchable = COUNTRIES.filter((c) => !data.flagDisabled?.[c.code]).length;
        const pct = totalCatchable ? Math.round((unique / totalCatchable) * 100) : 0;
        const selfCaught = list.filter((i) => !i.fromTrade).length;
        const trades = data.flagTradeHistory[interaction.user.id] || [];
        const tradePartners = new Set(trades.map((t) => t.withUserId)).size;
        const embed = new EmbedBuilder().setTitle(`👤 ${interaction.user.username}'s FlagsDex profile`).setColor(0x3498db).addFields(
          { name: 'Completion', value: `${unique} / ${totalCatchable} (${pct}%)`, inline: true },
          { name: 'Flags caught', value: `${list.length} (${unique} unique)`, inline: true },
          { name: 'Shiny', value: `${list.filter((i) => i.special).length}`, inline: true },
          { name: 'Self-caught', value: `${selfCaught}`, inline: true },
          { name: 'Trades completed', value: `${trades.length} (this server)`, inline: true },
          { name: 'Trade partners', value: `${tradePartners} (this server)`, inline: true },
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
      if (!hasFlagAdmin(interaction.member)) { await interaction.reply({ content: '🟥 Admins only.', ephemeral: true }); return; }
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
          { name: 'Card color', value: cfg.cardColor ? cfg.cardColor : '_default (per-rarity)_', inline: true },
        );
        await interaction.reply({ embeds: [embed] });
        return;
      }
      if (sub === 'cardcolor') {
        const hex = interaction.options.getString('hex');
        if (!hex) {
          cfg.cardColor = null;
          saveData(data);
          await interaction.reply({ content: '✅ Card color reset — ordinary cards will use the default per-rarity colors again.' });
          return;
        }
        if (!/^#?[0-9a-fA-F]{6}$/.test(hex)) { await interaction.reply({ content: 'That doesn\'t look like a hex color — try something like `#3498db`.', ephemeral: true }); return; }
        cfg.cardColor = hex.startsWith('#') ? hex : `#${hex}`;
        saveData(data);
        await interaction.reply({ content: `✅ Ordinary collection cards here will now use **${cfg.cardColor}** as their accent color.` });
        return;
      }
    }

    if (name === 'flagsadmin') {
      if (!hasFlagAdmin(interaction.member)) { await interaction.reply({ content: '🟥 Admins only.', ephemeral: true }); return; }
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
          endActiveEvent('manual');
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

      if (group === 'admins') {
        const list = (data.flagBotAdmins ??= []);
        if (sub === 'add') {
          const target = interaction.options.getUser('user');
          if (!list.includes(target.id)) { list.push(target.id); saveData(data); }
          await interaction.reply({ content: `✅ <@${target.id}> can now use \`/flagsadmin\`/\`/flagsconfig\` and claim the Admin Ball here.`, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'remove') {
          const target = interaction.options.getUser('user');
          data.flagBotAdmins = list.filter((id) => id !== target.id);
          saveData(data);
          await interaction.reply({ content: `✅ Revoked <@${target.id}>'s bot-admin access.`, allowedMentions: { parse: [] } });
          return;
        }
        if (sub === 'list') {
          await interaction.reply({ content: list.length ? `Bot admins: ${list.map((id) => `<@${id}>`).join(', ')}` : 'No extra bot admins — only real server Administrators can use this.', ephemeral: true, allowedMentions: { parse: [] } });
          return;
        }
      }

      if (group === 'catalog') {
        // Bot-wide catalog toggles — same idea as real Ballsdex's
        // Ball.enabled / Ball.tradeable fields, which live on the ball
        // itself (not per-server). Kept in data.flagDisabled/flagNoTrade
        // (global, like flagCollections) rather than per-guild, so one
        // "disable" sticks everywhere the bot is, consistent with the
        // real model.
        if (sub === 'list') {
          const disabled = Object.keys(data.flagDisabled || {});
          const noTrade = Object.keys(data.flagNoTrade || {});
          const nameFor = (code) => COUNTRIES.find((c) => c.code === code)?.name || code;
          const embed = new EmbedBuilder().setTitle('🌍 Catalog overrides (bot-wide)').setColor(0x3498db).addFields(
            { name: `Disabled (${disabled.length})`, value: disabled.length ? disabled.map(nameFor).join(', ').slice(0, 1000) : 'None', inline: false },
            { name: `Trade-blocked (${noTrade.length})`, value: noTrade.length ? noTrade.map(nameFor).join(', ').slice(0, 1000) : 'None', inline: false },
          );
          await interaction.reply({ embeds: [embed], ephemeral: true });
          return;
        }
        const countryName = interaction.options.getString('country');
        const match = findAnyFlagByName(countryName);
        if (!match) { await interaction.reply({ content: `Couldn't find a country/flag called "${countryName}".`, ephemeral: true }); return; }
        if (sub === 'disable') {
          data.flagDisabled = { ...(data.flagDisabled || {}), [match.code]: true };
          saveData(data);
          await interaction.reply({ content: `🚫 **${match.name}** is now disabled — it won't spawn and won't count toward completion totals, bot-wide.` });
          return;
        }
        if (sub === 'enable') {
          const next = { ...(data.flagDisabled || {}) };
          delete next[match.code];
          data.flagDisabled = next;
          saveData(data);
          await interaction.reply({ content: `✅ **${match.name}** is re-enabled.` });
          return;
        }
        if (sub === 'block-trade') {
          data.flagNoTrade = { ...(data.flagNoTrade || {}), [match.code]: true };
          saveData(data);
          await interaction.reply({ content: `🚫 **${match.name}** can no longer be traded (still catchable), bot-wide.` });
          return;
        }
        if (sub === 'allow-trade') {
          const next = { ...(data.flagNoTrade || {}) };
          delete next[match.code];
          data.flagNoTrade = next;
          saveData(data);
          await interaction.reply({ content: `✅ **${match.name}** can be traded again.` });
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
        const label = forced ? `**${forced.name}**${forced.historical ? ' 🏺 (historical)' : ''}${forced.prismatic ? ' 🌈 (prismatic)' : ''}${forced.adminOnly ? ' 🛡️ (admin-only — non-admins can\'t catch it)' : ''}${forcedEventTag ? ` 📅 (${forcedEventTag})` : ''}` : 'a random flag';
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
        if (country.adminOnly) {
          const targetMember = await guild.members.fetch(target.id).catch(() => null);
          if (!hasFlagAdmin(targetMember)) { await interaction.reply({ content: `🟥 **${target.username}** isn't an admin here, so they can't hold the Admin Ball. Grant them bot-admin access first with \`/flagsadmin admins add\`.`, ephemeral: true, allowedMentions: { parse: [] } }); return; }
        }
        const special = interaction.options.getBoolean('special') || false;
        data.flagCatchSeq = (data.flagCatchSeq || 0) + 1;
        const instance = {
          id: `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, code: country.code, name: country.name, special,
          serial: data.flagCatchSeq, attackBonus: rollStatBonus(), healthBonus: rollStatBonus(), caughtAt: Date.now(), favorite: false,
        };
        (data.flagCollections[target.id] ??= []).push(instance);
        const newlyUnlocked = checkAchievements(target.id);
        saveData(data);
        await interaction.reply({ content: `✅ Gave **${target.username}** ${special ? '✨ ' : ''}**${country.name}**${country.historical ? ' 🏺' : ''}${country.prismatic ? ' 🌈' : ''}${country.adminOnly ? ' 🛡️' : ''}.`, allowedMentions: { parse: [] } });
        if (newlyUnlocked.length) await interaction.followUp({ content: `<@${target.id}>\n${achievementUnlockText(target, newlyUnlocked)}`, allowedMentions: { users: [target.id] } }).catch(() => {});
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
          const { rank, total } = tierRankFor(inst.code);
          const cardBuf = await renderFlagCard(inst, interaction.guild.id);
          if (cardBuf) {
            await interaction.reply({ content: `<@${target.id}>'s **T${rank}/T${total}** catch`, files: [new AttachmentBuilder(cardBuf, { name: 'card.png' })], allowedMentions: { parse: [] } });
            return;
          }
          const tier = rarityTierFor(inst.code);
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
              { name: 'Catch #', value: catchTag(inst), inline: true },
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
          `🛡️ **${ADMIN_TIER.name}** — worth **${ADMIN_TIER.value}**, ${ADMIN_TIER.hp[0]} HP / ${ADMIN_TIER.atk[0]} Attack. ${ADMIN_FLAGS.length} flag: ${ADMIN_FLAGS.map((f) => f.name).join(', ')}. Never spawns naturally, and only an admin can claim it (see \`/flagsadmin admins\`) — the single strongest thing in the game.`,
          `🌈 **${PRISMATIC_TIER.name}** — worth **${PRISMATIC_TIER.value}**. ${PRISMATIC_FLAGS.length} flags: ${PRISMATIC_FLAGS.map((f) => f.name).join(', ')}. Can spawn naturally, but the odds are about **${(PRISMATIC_SPAWN_CHANCE * 100).toFixed(2)}%** per spawn.`,
          `🏺 **Mythic (Historical)** — worth **${HISTORICAL_TIER.value}**. ${HISTORICAL_FLAGS.length} flags, admin-only (never spawn naturally — see \`/flagsadmin spawn\`/\`give\`).`,
        ];
        for (const g of groups) {
          if (!g.names.length) continue;
          const shown = g.names.slice(0, 12).join(', ');
          lines.push(`${g.tier.emoji} **${g.tier.name}** — worth **${g.tier.value}**. ${g.names.length} flag(s): ${shown}${g.names.length > 12 ? `, +${g.names.length - 12} more` : ''}`);
        }
        const rankTotal = ADMIN_FLAGS.length + PRISMATIC_FLAGS.length + HISTORICAL_FLAGS.length + COUNTRIES.length;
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

