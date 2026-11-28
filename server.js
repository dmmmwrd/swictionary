'use strict';
// Swictionary multiplayer server (Node.js):
// Serves swictionary.html + PWA assets, runs online party rooms over WebSockets,
// handles 15s 3-word choice, optional server-side Claude proxy, /bug, /stats, and cloudflared tunnel.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8777);
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const HOSTED = !!process.env.SWICTIONARY_HOSTED;
const NO_TUNNEL = !!process.env.SWICTIONARY_NO_TUNNEL;
const TIP_URL = (process.env.TIP_URL || '').trim() || null;
const BUG_KEY = (process.env.BUG_KEY || '').trim() || null;
const ANTHROPIC_KEY = (process.env.ANTHROPIC_API_KEY || '').trim() || null;
const AI_PASSCODE = (process.env.AI_PASSCODE || '').trim() || null;
const BUG_DIR = path.join(ROOT, 'bugs');
const STATS_FILE = path.join(ROOT, 'stats', 'stats.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

const BUILD = (() => {
  const h = crypto.createHash('sha1');
  try { h.update(fs.readFileSync(path.join(ROOT, 'swictionary.html'))); } catch (_) {}
  return h.digest('hex').slice(0, 12);
})();

const WORDS = {
  easy: [
    'dog','cat','sun','tree','house','car','fish','star','ball','cup',
    'hat','book','chair','apple','banana','flower','clock','shoe','boat','moon',
    'egg','door','spoon','sock','kite','heart','balloon','cloud','pizza','cake',
    'duck','frog','pig','bear','rabbit','bird','snake','bell','tent','pencil',
    'lamp','candle','ladder','rainbow','flag','sheep','lollipop','mountain'
  ],
  medium: [
    'elephant','bicycle','guitar','penguin','rainbow','castle','dragon','pizza','robot','octopus',
    'lighthouse','windmill','campfire','helicopter','sandwich','turtle','mermaid','telescope','volcano','spider',
    'ladder','anchor','snail','whale','crab','snowman','umbrella','mushroom','butterfly','cactus',
    'ghost','diamond','cupcake','coffee mug','key','camera','gift','crown','lion','monkey',
    'fox','hedgehog','airplane','train','bridge','owl','chicken','mouse','ladybug','bee'
  ],
  hard: [
    'tornado','ferris wheel','hot air balloon','roller coaster','beehive','waterfall','skeleton','jellyfish','chandelier','scarecrow',
    'hourglass','magnifying glass','birdcage','porcupine','cannon','stethoscope','drawbridge','iceberg','fountain','fireworks',
    'submarine','astronaut','trampoline','parachute','boomerang','saxophone','chameleon','platypus','seahorse','unicorn',
    'dragonfly','dinosaur','scissors','giraffe','dolphin','shark','rocket','compass','hammock','glacier'
  ],
};

let publicUrl = null;
let tunnelStatus = 'off';

function lanIp() {
  const ifs = os.networkInterfaces();
  let best = null;
  for (const name of Object.keys(ifs)) {
    for (const i of ifs[name]) {
      if (i.family !== 'IPv4' || i.internal) continue;
      if (/virtual|vmware|vethernet|wsl|docker|loopback/i.test(name)) continue;
      if (!best || /wi-?fi|ethernet|eth|en0|wlan/i.test(name)) best = i.address;
    }
  }
  return best || 'localhost';
}
const lanUrl = () => (HOSTED ? null : `http://${lanIp()}:${PORT}`);

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
}

// ---------- Bug reports ----------
const bugRate = new Map();
function bugAllowed(ip) {
  const now = Date.now(), arr = (bugRate.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  arr.push(now); bugRate.set(ip, arr);
  return arr.length <= 5;
}
function saveBug(report, ip) {
  const rec = { at: new Date().toISOString(), ip, build: BUILD, ...report };
  const line = JSON.stringify(rec);
  console.log(`  BUG REPORT from ${report.name || '?'} in room ${report.code || '-'} (${report.phase || '?'}): ${String(report.text || '').slice(0, 300)}`);
  console.log('  BUG DETAIL ' + line.slice(0, 4000));
  try { fs.mkdirSync(BUG_DIR, { recursive: true }); fs.appendFileSync(path.join(BUG_DIR, `bugs-${rec.at.slice(0, 10)}.jsonl`), line + '\n'); } catch (e) { console.log('  Could not write bug file:', e.message); }
}
function listBugs() {
  try { return fs.readdirSync(BUG_DIR).filter((f) => f.endsWith('.jsonl')).sort().map((f) => fs.readFileSync(path.join(BUG_DIR, f), 'utf8')).join(''); }
  catch (_) { return ''; }
}

// ---------- Usage stats ----------
const STARTED_AT = new Date().toISOString();
const STAT_KEYS = ['rooms', 'joins', 'games', 'turns', 'gamesFinished', 'aiCalls', 'bugs'];
const stats = (() => {
  try { const j = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); if (j && j.days) return j; } catch (_) {}
  return { since: STARTED_AT, days: {}, totals: Object.fromEntries(STAT_KEYS.map((k) => [k, 0])), peakHumans: 0, peakRooms: 0 };
})();
let statsSaveTimer = null;
function saveStats() {
  clearTimeout(statsSaveTimer);
  statsSaveTimer = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true }); fs.writeFileSync(STATS_FILE, JSON.stringify(stats)); } catch (_) {}
  }, 1500);
}
const today = () => new Date().toISOString().slice(0, 10);
function bump(key, n = 1) {
  const d = today();
  if (!stats.days[d]) stats.days[d] = Object.fromEntries(STAT_KEYS.map((k) => [k, 0]));
  stats.days[d][key] = (stats.days[d][key] || 0) + n;
  stats.totals[key] = (stats.totals[key] || 0) + n;
  for (const k of Object.keys(stats.days).sort().slice(0, -60)) delete stats.days[k];
  saveStats();
}
function liveCounts() {
  let humans = 0, playing = 0;
  for (const r of rooms.values()) {
    humans += r.players.filter((x) => !x.isAI && x.connected).length;
    if (r.phase === 'choosing' || r.phase === 'playing' || r.phase === 'waiting_ai' || r.phase === 'reveal') playing++;
  }
  return { rooms: rooms.size, humans, playing };
}
function notePeaks() {
  const c = liveCounts();
  if (c.humans > stats.peakHumans) { stats.peakHumans = c.humans; saveStats(); }
  if (c.rooms > stats.peakRooms) { stats.peakRooms = c.rooms; saveStats(); }
}
function statsJson() {
  return {
    build: BUILD, serverStarted: STARTED_AT, countingSince: stats.since,
    now: liveCounts(),
    today: stats.days[today()] || Object.fromEntries(STAT_KEYS.map((k) => [k, 0])),
    totals: stats.totals, peakHumans: stats.peakHumans, peakRooms: stats.peakRooms, days: stats.days,
  };
}
function statsHtml(key) {
  const j = statsJson();
  const esc = (x) => String(x ?? 0).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const days = Object.keys(j.days).sort().reverse().slice(0, 30);
  const row = (label, v) => `<tr><td>${esc(label)}</td><td>${esc(v.rooms)}</td><td>${esc(v.joins)}</td><td>${esc(v.games)}</td><td>${esc(v.turns)}</td><td>${esc(v.gamesFinished)}</td><td>${esc(v.aiCalls)}</td><td>${esc(v.bugs)}</td></tr>`;
  const hours = Math.round((Date.now() - Date.parse(j.serverStarted)) / 36e5 * 10) / 10;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swictionary stats</title>
<style>body{font-family:system-ui,sans-serif;background:#0f0f1a;color:#eef0ff;margin:0;padding:18px;max-width:820px}h1,h2{color:#2dd4bf}
.now{display:flex;gap:12px;flex-wrap:wrap}.card{background:#1b1b2c;border:1px solid #32324e;border-radius:12px;padding:12px 16px;min-width:120px}.card b{display:block;font-size:30px;color:#2dd4bf}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{padding:6px 8px;text-align:right;border-bottom:1px solid #26263d}th:first-child,td:first-child{text-align:left}th{color:#9aa0c4;font-weight:600}
.hint{color:#9aa0c4;font-size:13px}a{color:#2dd4bf}</style>
<h1>Swictionary stats</h1>
<div class="now"><div class="card"><b>${j.now.rooms}</b>rooms open</div><div class="card"><b>${j.now.humans}</b>people connected</div><div class="card"><b>${j.now.playing}</b>games in progress</div></div>
<p class="hint">Server up ${hours} h (build ${esc(j.build)}). Counting since ${esc(j.countingSince.slice(0, 16).replace('T', ' '))} UTC. Peak: ${j.peakHumans} people, ${j.peakRooms} rooms at once.</p>
<h2>Totals</h2>
<table><tr><th></th><th>Rooms</th><th>Joins</th><th>Games</th><th>Turns</th><th>Finished</th><th>AI calls</th><th>Bugs</th></tr>${row('Today (UTC)', j.today)}${row('All time', j.totals)}</table>
<h2>By day</h2>
<table><tr><th>Day</th><th>Rooms</th><th>Joins</th><th>Games</th><th>Turns</th><th>Finished</th><th>AI calls</th><th>Bugs</th></tr>${days.map((d) => row(d, j.days[d])).join('') || '<tr><td colspan=8>Nothing yet.</td></tr>'}</table>
<p class="hint"><a href="/stats.json?key=${encodeURIComponent(key)}">raw JSON</a> · <a href="/bugs?key=${encodeURIComponent(key)}">bug reports</a></p>`;
}

// ---------- Server-side Claude AI Proxy (optional) ----------
const aiRate = new Map();
function aiAllowed(ip) {
  const now = Date.now(), arr = (aiRate.get(ip) || []).filter((t) => now - t < 60 * 60 * 1000);
  if (arr.length >= 90) return false;
  arr.push(now); aiRate.set(ip, arr);
  return true;
}
function anthropicReq(method, apiPath, payloadObj) {
  return new Promise((resolve, reject) => {
    const body = payloadObj ? JSON.stringify(payloadObj) : null;
    const req = https.request({
      hostname: 'api.anthropic.com',
      path: apiPath,
      method,
      headers: {
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
        ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
      },
    }, (res) => {
      let chunks = '';
      res.on('data', (d) => { chunks += d; });
      res.on('end', () => resolve({ status: res.statusCode || 500, body: chunks }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// ---------- Word matching ----------
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
}
function singular(w) {
  return w.replace(/ies$/, 'y').replace(/(ses|xes|zes|ches|shes)$/, (m) => m.slice(0, -2)).replace(/s$/, '');
}
function matches(guess, target) {
  const g = norm(guess), t = norm(target);
  if (!g || !t) return false;
  if (g === t) return true;
  const gs = g.split(' ').map(singular), ts = t.split(' ').map(singular);
  const gj = gs.join(' '), tj = ts.join(' ');
  if (gj === tj) return true;
  if (ts.length === 1 && gs.includes(ts[0]) && ts[0].length >= 3) return true;
  if (gs.length === 1 && ts.includes(gs[0]) && gs[0].length >= 3) return true;
  if (gj.includes(tj) && tj.length >= 4) return true;
  if (tj.includes(gj) && gj.length >= 4) return true;
  return false;
}
function editDist(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  const dp = Array.from({ length: m + 1 }, (_, i) => i);
  for (let j = 1; j <= n; j++) {
    let prev = dp[0]; dp[0] = j;
    for (let i = 1; i <= m; i++) {
      const tmp = dp[i];
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1]);
      prev = tmp;
    }
  }
  return dp[m];
}
function isCloseGuess(guess, answers) {
  const g = norm(guess);
  if (g.length < 4) return false;
  return answers.some((a) => {
    const t = norm(a);
    return t.length >= 4 && editDist(g, t) <= (t.length >= 7 ? 2 : 1);
  });
}
function maskWord(w) {
  return String(w || '').replace(/[A-Za-z]/g, '_');
}

// ---------- Rooms ----------
const rooms = new Map();
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CHOICE_SECS = 15;

function newCode() {
  let c;
  do { c = Array.from({ length: 4 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join(''); } while (rooms.has(c));
  return c;
}
const uid = () => crypto.randomBytes(6).toString('hex');
function cleanName(n) {
  const s = String(n || '').replace(/[^\w \-'.]/g, '').trim().slice(0, 16);
  if (!s) throw new Error('Please enter a name.');
  return s;
}
function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function createRoom(code, hostId) {
  return {
    code,
    hostId,
    phase: 'lobby', // lobby | choosing | waiting_ai | playing | reveal | gameover
    settings: { gameMode: 'ffa', roundsPerPlayer: 2, secs: 75, diff: 'mixed', aiMode: 'off' },
    players: [],    // [{ id, name, token, score, solves, team, connected, isAI }]
    teamScores: { teal: 0, purple: 0, coop: 0 },
    sockets: new Map(),
    usedWords: new Set(),
    turnOrder: [],
    turnIndex: 0,
    turnToken: 0,
    drawerId: null,
    choices: [],    // [{ word, diff }] during 'choosing'
    word: '',
    answers: [],
    wordDiff: '',
    improvised: false,
    endsAt: 0,
    guessedIds: new Set(),
    turnGuesserPts: [], // [{ pid, pts }] for anti-sandbagging drawer calc
    strokes: [],
    activeStroke: null,
    lastReveal: null,
    timer: null,
    nextTimer: null,
    reaper: null,
    lobbyReapers: new Map(),
  };
}

function nextBalancedTeam(room) {
  const teal = room.players.filter((p) => p.team === 'teal').length;
  const purple = room.players.filter((p) => p.team === 'purple').length;
  return teal <= purple ? 'teal' : 'purple';
}

function ensureTeamsBalanced(room) {
  for (const p of room.players) {
    if (p.team !== 'teal' && p.team !== 'purple') p.team = nextBalancedTeam(room);
  }
}

function syncAIPlayer(room) {
  const want = room.settings.aiMode !== 'off';
  const idx = room.players.findIndex((p) => p.isAI);
  if (want && idx < 0) {
    room.players.push({ id: 'claude-ai', name: 'Claude AI', token: null, score: 0, solves: 0, team: nextBalancedTeam(room), connected: true, isAI: true });
  } else if (!want && idx >= 0) {
    room.players.splice(idx, 1);
  }
}

function ensureHost(room) {
  const ok = room.players.find((p) => p.id === room.hostId && !p.isAI && p.connected);
  if (ok) return;
  const h = room.players.find((p) => !p.isAI && p.connected);
  if (h) room.hostId = h.id;
}

function roomView(room, pid) {
  const isDrawer = pid && pid === room.drawerId;
  const drawer = room.players.find((p) => p.id === room.drawerId);
  const me = room.players.find((p) => p.id === pid);
  const canGuessRole = !isDrawer && (room.settings.gameMode !== 'teams' || (me && drawer && me.team === drawer.team));
  const revealWord = room.phase === 'reveal' || room.phase === 'gameover' || isDrawer || room.guessedIds.has(pid);
  return {
    code: room.code,
    phase: room.phase,
    hostId: room.hostId,
    settings: room.settings,
    teamScores: room.teamScores,
    players: room.players.map((p) => ({
      id: p.id, name: p.name, score: p.score, solves: p.solves || 0, team: p.team || 'teal',
      connected: p.connected, isAI: !!p.isAI,
      guessed: room.guessedIds.has(p.id),
    })),
    turnIndex: room.turnIndex,
    totalTurns: room.turnOrder.length,
    drawerId: room.drawerId,
    drawerName: drawer ? drawer.name : '',
    drawerTeam: drawer ? drawer.team : null,
    drawerIsAI: !!(drawer && drawer.isAI),
    canGuessRole,
    choices: (room.phase === 'choosing' && isDrawer) ? room.choices : null,
    maskedWord: room.word ? maskWord(room.word) : '',
    secretWord: revealWord ? room.word : null,
    wordDiff: room.wordDiff,
    endsAt: room.endsAt,
    secs: room.phase === 'choosing' ? CHOICE_SECS : room.settings.secs,
    guessedIds: [...room.guessedIds],
    lastReveal: room.lastReveal,
    turnToken: room.turnToken,
    now: Date.now(),
  };
}

function broadcastState(room) {
  for (const p of room.players) {
    if (p.isAI) continue;
    const ws = room.sockets.get(p.id);
    if (ws) send(ws, { t: 'state', s: roomView(room, p.id) });
  }
}

function broadcastFeed(room, kind, from, text, pts) {
  const msg = { t: 'feed', kind, from, text, pts: pts || 0 };
  for (const ws of room.sockets.values()) send(ws, msg);
}

function relayCanvas(room, fromPid, msg) {
  for (const [pid, ws] of room.sockets) {
    if (pid !== fromPid) send(ws, msg);
  }
}

function pickFromBucket(room, diff, excludeSet) {
  const pool = (WORDS[diff] || WORDS.easy).filter((w) => !excludeSet.has(w));
  let fresh = pool.filter((w) => !room.usedWords.has(w));
  if (!fresh.length) fresh = pool;
  if (!fresh.length) return null;
  const word = fresh[Math.floor(Math.random() * fresh.length)];
  excludeSet.add(word);
  return { word, diff };
}

function pickWordChoices(room) {
  const d = room.settings.diff;
  const chosen = [];
  const ex = new Set();
  if (d === 'mixed') {
    for (const bucket of ['easy', 'medium', 'hard']) {
      const c = pickFromBucket(room, bucket, ex);
      if (c) chosen.push(c);
    }
  } else {
    for (let i = 0; i < 3; i++) {
      const c = pickFromBucket(room, d, ex);
      if (c) chosen.push(c);
    }
  }
  if (!chosen.length) chosen.push({ word: 'house', diff: 'easy' });
  return chosen;
}

function guesserIds(room) {
  const drawer = room.players.find((p) => p.id === room.drawerId);
  return room.players
    .filter((p) => {
      if (p.id === room.drawerId) return false;
      if (room.settings.gameMode === 'teams' && drawer && p.team !== drawer.team) return false;
      if (p.isAI) return room.settings.aiMode === 'both';
      return p.connected;
    })
    .map((p) => p.id);
}

function startGame(room) {
  syncAIPlayer(room);
  ensureTeamsBalanced(room);
  const active = room.players.filter((p) => p.isAI || p.connected);
  if (active.length < 2) throw new Error('Need at least 2 players (or turn on Claude AI) to start.');
  clearTimeout(room.timer); clearTimeout(room.nextTimer);
  room.usedWords.clear();
  room.teamScores = { teal: 0, purple: 0, coop: 0 };
  for (const p of room.players) { p.score = 0; p.solves = 0; }
  room.turnOrder = [];

  if (room.settings.gameMode === 'teams') {
    const teal = active.filter((p) => p.team === 'teal');
    const purple = active.filter((p) => p.team === 'purple');
    if (teal.length < 2 || purple.length < 2) {
      throw new Error('Team mode needs at least 2 players on Team Teal and 2 on Team Purple.');
    }
    const perTeam = Math.max(teal.length, purple.length) * room.settings.roundsPerPlayer;
    for (let i = 0; i < perTeam; i++) {
      room.turnOrder.push(teal[i % teal.length].id);
      room.turnOrder.push(purple[i % purple.length].id);
    }
  } else {
    for (let r = 0; r < room.settings.roundsPerPlayer; r++) {
      for (const p of active) room.turnOrder.push(p.id);
    }
  }
  room.turnIndex = 0;
  bump('games');
  startTurn(room);
}

function startTurn(room) {
  clearTimeout(room.timer); clearTimeout(room.nextTimer);
  while (room.turnIndex < room.turnOrder.length) {
    const did = room.turnOrder[room.turnIndex];
    const drawer = room.players.find((p) => p.id === did && (p.isAI || p.connected));
    if (drawer) break;
    room.turnIndex++;
  }
  if (room.turnIndex >= room.turnOrder.length) {
    room.phase = 'gameover';
    room.drawerId = null;
    room.endsAt = 0;
    bump('gamesFinished');
    broadcastState(room);
    return;
  }
  room.turnToken++;
  room.drawerId = room.turnOrder[room.turnIndex];
  const drawer = room.players.find((p) => p.id === room.drawerId);
  room.guessedIds = new Set();
  room.turnGuesserPts = [];
  room.strokes = [];
  room.activeStroke = null;
  room.lastReveal = null;
  room.improvised = false;
  room.choices = [];
  room.word = '';
  room.answers = [];
  bump('turns');
  for (const ws of room.sockets.values()) send(ws, { t: 'canvasSync', strokes: [] });

  if (drawer.isAI) {
    room.phase = 'waiting_ai';
    room.wordDiff = room.settings.diff;
    room.endsAt = 0;
    broadcastState(room);
    broadcastFeed(room, 'sys', '', 'Claude AI is picking something to draw…');
    const hostWs = room.sockets.get(room.hostId);
    if (hostWs) send(hostWs, { t: 'aiNeedDrawing', diff: room.settings.diff, turnToken: room.turnToken });
    else endTurn(room, 'skip');
    return;
  }

  // Human drawer gets 3 choices for 15 seconds
  room.choices = pickWordChoices(room);
  room.phase = 'choosing';
  room.endsAt = Date.now() + CHOICE_SECS * 1000;
  broadcastState(room);
  broadcastFeed(room, 'sys', '', `${drawer.name} is choosing a word… (${CHOICE_SECS}s)`);
  const tok = room.turnToken;
  room.timer = setTimeout(() => {
    if (room.phase === 'choosing' && room.turnToken === tok) {
      commitWordChoice(room, 0);
    }
  }, CHOICE_SECS * 1000);
}

function commitWordChoice(room, index) {
  if (room.phase !== 'choosing') return;
  clearTimeout(room.timer);
  const idx = (Number.isInteger(index) && index >= 0 && index < room.choices.length) ? index : 0;
  const pick = room.choices[idx] || { word: 'house', diff: 'easy' };
  room.choices = [];
  room.word = pick.word;
  room.answers = [pick.word];
  room.wordDiff = pick.diff;
  room.usedWords.add(pick.word);
  room.phase = 'playing';
  room.endsAt = Date.now() + room.settings.secs * 1000;
  const drawer = room.players.find((p) => p.id === room.drawerId);
  broadcastState(room);
  broadcastFeed(room, 'sys', '', `${drawer ? drawer.name : 'Drawer'} is drawing! (${room.settings.secs}s)`);
  scheduleTurnEnd(room);
}

function scheduleTurnEnd(room) {
  clearTimeout(room.timer);
  const tok = room.turnToken;
  const ms = Math.max(100, room.endsAt - Date.now());
  room.timer = setTimeout(() => {
    if (room.phase === 'playing' && room.turnToken === tok) endTurn(room, 'timeout');
  }, ms);
}

function endTurn(room, reason) {
  if (!['choosing', 'playing', 'waiting_ai'].includes(room.phase)) return;
  clearTimeout(room.timer); clearTimeout(room.nextTimer);

  // Free-for-All anti-sandbagging drawer payout:
  // Rewards drawing fast & clearly by paying slightly MORE than the average guesser in 3+ player games.
  let drawerPts = 0;
  const drawer = room.players.find((p) => p.id === room.drawerId);
  if (room.settings.gameMode === 'ffa' && drawer && room.turnGuesserPts.length > 0) {
    const expected = Math.max(room.turnGuesserPts.length, guesserIds(room).length);
    const solved = room.turnGuesserPts.length;
    const avgPts = room.turnGuesserPts.reduce((a, b) => a + b.pts, 0) / solved;
    const mult = expected >= 2 ? 1.1 : 0.85;
    drawerPts = Math.round(avgPts * (solved / expected) * mult);
    drawer.score += drawerPts;
    broadcastFeed(room, 'hit', drawer.name, `🎨 ${drawer.name} (drawer) +${drawerPts} (${solved}/${expected} guessed · avg ${Math.round(avgPts)})`, drawerPts);
  }

  room.phase = 'reveal';
  room.endsAt = 0;
  room.choices = [];
  room.lastReveal = { word: room.word, reason, improvised: room.improvised, drawerPts };
  const label = room.word ? `“${room.word}”` : 'that turn';
  if (reason === 'all') broadcastFeed(room, 'hit', '', room.settings.gameMode === 'ffa' ? `Everyone guessed ${label}!` : `Solved! It was ${label}!`);
  else if (reason === 'skip') broadcastFeed(room, 'sys', '', `Turn skipped${room.word ? ' — the word was ' + label : ''}.`);
  else broadcastFeed(room, 'sys', '', `Time’s up! The word was ${label}.`);
  if (room.improvised) broadcastFeed(room, 'sys', '', '✨ Claude improvised this drawing.');
  broadcastState(room);
  const tok = room.turnToken;
  room.nextTimer = setTimeout(() => {
    if (room.phase === 'reveal' && room.turnToken === tok) {
      room.turnIndex++;
      startTurn(room);
    }
  }, 3500);
}

function handleGuess(room, guesserId, text, isAI) {
  if (room.phase !== 'playing') return;
  if (guesserId === room.drawerId || room.guessedIds.has(guesserId)) return;
  const player = room.players.find((p) => p.id === guesserId);
  const drawer = room.players.find((p) => p.id === room.drawerId);
  if (!player) return;
  if (room.settings.gameMode === 'teams' && drawer && player.team !== drawer.team) return;
  const clean = String(text || '').trim().slice(0, 80);
  if (!clean) return;

  if (room.answers.some((a) => matches(clean, a))) {
    room.guessedIds.add(guesserId);
    const secsLeft = Math.max(0, Math.round((room.endsAt - Date.now()) / 1000));
    player.solves = (player.solves || 0) + 1;

    if (room.settings.gameMode === 'coop') {
      const pts = 50 + secsLeft;
      room.teamScores.coop += pts;
      player.score += pts;
      broadcastFeed(room, 'hit', player.name, `✓ ${player.name} nailed it! Team +${pts} (50 + ${secsLeft}s speed)`, pts);
      broadcastState(room);
      endTurn(room, 'all');
      return;
    }

    if (room.settings.gameMode === 'teams') {
      const pts = 50 + secsLeft;
      const team = drawer ? drawer.team : player.team;
      const teamLabel = team === 'purple' ? 'Team Purple' : 'Team Teal';
      room.teamScores[team] = (room.teamScores[team] || 0) + pts;
      player.score += pts;
      broadcastFeed(room, 'hit', player.name, `✓ ${player.name} got it for ${teamLabel}! +${pts} (50 + ${secsLeft}s speed)`, pts);
      broadcastState(room);
      endTurn(room, 'all');
      return;
    }

    // Free-for-All: steep place + speed bonus (1st: 50+s, 2nd: 35+0.7s, 3rd+: 25+0.5s)
    const place = room.guessedIds.size;
    let pts, placeLabel;
    if (place === 1) { pts = 50 + secsLeft; placeLabel = '1st'; }
    else if (place === 2) { pts = 35 + Math.round(secsLeft * 0.7); placeLabel = '2nd'; }
    else { pts = 25 + Math.round(secsLeft * 0.5); placeLabel = `${place}th`; }
    player.score += pts;
    room.turnGuesserPts.push({ pid: guesserId, pts });
    broadcastFeed(room, 'hit', player.name, `✓ ${player.name} guessed it! +${pts} (${placeLabel} · ${secsLeft}s left)`, pts);
    broadcastState(room);
    const expected = guesserIds(room);
    if (expected.length > 0 && expected.every((id) => room.guessedIds.has(id))) {
      endTurn(room, 'all');
    }
    return;
  }

  if (isAI) {
    broadcastFeed(room, 'ai', player.name, `Claude AI: “${clean}”`);
    return;
  }

  if (isCloseGuess(clean, room.answers)) {
    const ws = room.sockets.get(guesserId);
    if (ws) send(ws, { t: 'feed', kind: 'close', from: '', text: `🔥 “${clean}” is super close! Check spelling.` });
    return;
  }
  broadcastFeed(room, 'guess', player.name, `${player.name}: ${clean}`);
}

function canDrawNow(room, pid) {
  if (room.phase !== 'playing') return false;
  const drawer = room.players.find((p) => p.id === room.drawerId);
  if (!drawer) return false;
  return drawer.isAI ? pid === room.hostId : pid === room.drawerId;
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/info') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true, lan: lanUrl(), public: publicUrl, tunnel: tunnelStatus, port: PORT,
      hosted: HOSTED, tipUrl: TIP_URL, build: BUILD,
      serverAI: !!ANTHROPIC_KEY, serverAIPinRequired: !!(ANTHROPIC_KEY && AI_PASSCODE),
    }));
    return;
  }
  if (url.pathname === '/bug' && req.method === 'POST') {
    const ip = clientIp(req);
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 200 * 1024) { res.writeHead(413); res.end(); req.destroy(); } });
    req.on('end', () => {
      if (res.writableEnded) return;
      if (!bugAllowed(ip)) { res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end('Too many reports. Please wait a bit.'); return; }
      let report; try { report = JSON.parse(body); } catch (_) { res.writeHead(400); res.end(); return; }
      if (!report || typeof report.text !== 'string' || !report.text.trim()) { res.writeHead(400); res.end(); return; }
      report.text = report.text.slice(0, 1500);
      saveBug(report, ip); bump('bugs');
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}');
    });
    return;
  }
  if (url.pathname === '/stats' || url.pathname === '/stats.json') {
    if (!BUG_KEY || url.searchParams.get('key') !== BUG_KEY) { res.writeHead(404); res.end(); return; }
    if (url.pathname === '/stats.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(statsJson(), null, 1));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(statsHtml(BUG_KEY));
    return;
  }
  if (url.pathname === '/bugs') {
    if (!BUG_KEY || url.searchParams.get('key') !== BUG_KEY) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(listBugs() || 'No bug reports since the server started.');
    return;
  }
  if (url.pathname === '/api/models' && req.method === 'GET') {
    if (!ANTHROPIC_KEY) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Server Claude AI is not enabled.' } })); return; }
    if (AI_PASSCODE && (req.headers['x-ai-passcode'] || '').trim() !== AI_PASSCODE) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid or missing AI passcode.' } }));
      return;
    }
    anthropicReq('GET', '/v1/models?limit=100', null)
      .then((r) => { res.writeHead(r.status, { 'Content-Type': 'application/json' }); res.end(r.body); })
      .catch((e) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: e.message } })); });
    return;
  }
  if (url.pathname === '/api/claude' && req.method === 'POST') {
    if (!ANTHROPIC_KEY) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Server Claude AI is not enabled.' } })); return; }
    if (AI_PASSCODE && (req.headers['x-ai-passcode'] || '').trim() !== AI_PASSCODE) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid or missing AI passcode.' } }));
      return;
    }
    const ip = clientIp(req);
    if (!aiAllowed(ip)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Hourly server AI limit reached. Try again later or use your own API key.' } }));
      return;
    }
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 2 * 1024 * 1024) { res.writeHead(413); res.end(); req.destroy(); } });
    req.on('end', () => {
      if (res.writableEnded) return;
      let j; try { j = JSON.parse(body); } catch (_) { res.writeHead(400); res.end(); return; }
      const payload = {
        model: String(j.model || 'claude-sonnet-5-5').slice(0, 64),
        max_tokens: Math.min(3000, Math.max(16, Number(j.max_tokens) || 24)),
        messages: Array.isArray(j.messages) ? j.messages.slice(0, 2) : [],
      };
      bump('aiCalls');
      anthropicReq('POST', '/v1/messages', payload)
        .then((r) => { res.writeHead(r.status, { 'Content-Type': 'application/json' }); res.end(r.body); })
        .catch((e) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: e.message } })); });
    });
    return;
  }

  let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  if (!rel || rel === 'index.html' || rel === 'swictionary.html' || /^[A-Za-z]{4}$/.test(rel)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    fs.createReadStream(path.join(ROOT, 'swictionary.html')).pipe(res);
    return;
  }
  const pubFile = path.normalize(path.join(PUBLIC, rel));
  if (pubFile.startsWith(PUBLIC) && fs.existsSync(pubFile) && !fs.statSync(pubFile).isDirectory()) {
    res.writeHead(200, { 'Content-Type': MIME[path.extname(pubFile).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(pubFile).pipe(res);
    return;
  }
  // SPA fallback
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  fs.createReadStream(path.join(ROOT, 'swictionary.html')).pipe(res);
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server });
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (_) {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, 25000);

wss.on('connection', (ws) => {
  ws.room = null; ws.pid = null; ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    try { handleMsg(ws, m); } catch (e) { send(ws, { t: 'error', msg: e.message || String(e) }); }
  });
  ws.on('close', () => onLeave(ws, false));
});

function requireRoom(ws) { if (!ws.room) throw new Error('You are not in a room.'); return ws.room; }
function requireHost(ws) {
  const room = requireRoom(ws);
  if (room.hostId !== ws.pid) throw new Error('Only the host can do that.');
  return room;
}

function joinSocket(ws, room, pid, token) {
  ws.room = room; ws.pid = pid;
  room.sockets.set(pid, ws);
  clearTimeout(room.reaper);
  send(ws, { t: 'joined', pid, token, code: room.code, lan: lanUrl(), public: publicUrl, tunnel: tunnelStatus });
  send(ws, { t: 'canvasSync', strokes: room.strokes });
  broadcastState(room);
}

function handleMsg(ws, m) {
  switch (m.t) {
    case 'create': {
      if (ws.room) onLeave(ws, true);
      const name = cleanName(m.name);
      const code = newCode();
      const pid = uid(), token = uid();
      const room = createRoom(code, pid);
      room.players.push({ id: pid, name, token, score: 0, solves: 0, team: 'teal', connected: true, isAI: false });
      rooms.set(code, room);
      joinSocket(ws, room, pid, token);
      bump('rooms'); bump('joins'); notePeaks();
      console.log(`  Room ${code} opened by ${name} (${rooms.size} open)`);
      broadcastFeed(room, 'sys', '', `${name} created room ${code}.`);
      break;
    }
    case 'join': {
      if (ws.room) onLeave(ws, true);
      const code = String(m.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) throw new Error(`No room found with code ${code}.`);
      const name = cleanName(m.name);
      let p = m.token ? room.players.find((x) => !x.isAI && x.token === m.token) : null;
      if (!p) p = room.players.find((x) => !x.isAI && !x.connected && x.name.toLowerCase() === name.toLowerCase());
      if (p) {
        const old = room.sockets.get(p.id);
        if (old && old !== ws) { old.room = null; old.pid = null; try { old.close(); } catch (_) {} }
        p.connected = true;
        clearTimeout(room.lobbyReapers.get(p.id));
        room.lobbyReapers.delete(p.id);
        ensureHost(room);
        joinSocket(ws, room, p.id, p.token);
        broadcastFeed(room, 'sys', '', `${p.name} reconnected.`);
        break;
      }
      const humans = room.players.filter((x) => !x.isAI);
      if (humans.length >= 8) throw new Error('Room is full (8 players max).');
      if (room.players.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new Error('That name is already taken in this room.');
      const pid = uid(), token = uid();
      room.players.push({ id: pid, name, token, score: 0, solves: 0, team: nextBalancedTeam(room), connected: true, isAI: false });
      if (['choosing', 'playing', 'reveal', 'waiting_ai'].includes(room.phase)) {
        room.turnOrder.push(pid);
      }
      ensureHost(room);
      joinSocket(ws, room, pid, token);
      bump('joins'); notePeaks();
      broadcastFeed(room, 'sys', '', `${name} joined the party!`);
      break;
    }
    case 'leave': onLeave(ws, true); break;
    case 'settings': {
      const room = requireHost(ws);
      if (room.phase !== 'lobby') throw new Error('Settings can only be changed in the lobby.');
      const s = room.settings, i = m.settings || {};
      if (['ffa', 'coop', 'teams'].includes(i.gameMode)) s.gameMode = i.gameMode;
      if ([1, 2, 3].includes(+i.roundsPerPlayer)) s.roundsPerPlayer = +i.roundsPerPlayer;
      if ([45, 60, 75, 90].includes(+i.secs)) s.secs = +i.secs;
      if (['easy', 'medium', 'hard', 'mixed'].includes(i.diff)) s.diff = i.diff;
      if (['off', 'draw', 'both'].includes(i.aiMode)) s.aiMode = i.aiMode;
      syncAIPlayer(room);
      ensureTeamsBalanced(room);
      broadcastState(room);
      break;
    }
    case 'setTeam': {
      const room = requireRoom(ws);
      if (room.phase !== 'lobby') throw new Error('Teams can only be changed in the lobby.');
      const targetId = m.id || ws.pid;
      if (targetId !== ws.pid && room.hostId !== ws.pid) throw new Error('Only the host can move other players.');
      const p = room.players.find((x) => x.id === targetId);
      if (!p) return;
      p.team = m.team === 'purple' ? 'purple' : m.team === 'teal' ? 'teal' : (p.team === 'teal' ? 'purple' : 'teal');
      broadcastState(room);
      break;
    }
    case 'removePlayer': {
      const room = requireHost(ws);
      if (room.phase !== 'lobby') throw new Error('Players can only be removed in the lobby.');
      const idx = room.players.findIndex((x) => x.id === m.id && !x.isAI && x.id !== ws.pid);
      if (idx < 0) throw new Error('Cannot remove that player.');
      const [p] = room.players.splice(idx, 1);
      const sock = room.sockets.get(p.id);
      room.sockets.delete(p.id);
      if (sock) { send(sock, { t: 'kicked' }); sock.room = null; sock.pid = null; }
      broadcastFeed(room, 'sys', '', `${p.name} was removed from the room.`);
      broadcastState(room);
      break;
    }
    case 'start': {
      const room = requireHost(ws);
      if (room.phase !== 'lobby' && room.phase !== 'gameover') throw new Error('Game already in progress.');
      startGame(room);
      break;
    }
    case 'backToLobby': {
      const room = requireHost(ws);
      clearTimeout(room.timer); clearTimeout(room.nextTimer);
      room.phase = 'lobby';
      room.drawerId = null;
      room.endsAt = 0;
      room.strokes = [];
      room.choices = [];
      broadcastState(room);
      break;
    }
    case 'pickWord': {
      const room = requireRoom(ws);
      if (room.phase !== 'choosing' || ws.pid !== room.drawerId) return;
      commitWordChoice(room, Number(m.index));
      break;
    }
    case 'aiReady': {
      const room = requireHost(ws);
      if (room.phase !== 'waiting_ai' || m.turnToken !== room.turnToken) return;
      const word = String(m.word || '').trim().slice(0, 40);
      if (!word) { endTurn(room, 'skip'); return; }
      const answers = Array.isArray(m.answers) && m.answers.length ? m.answers.map((a) => String(a).trim()).filter(Boolean) : [word];
      if (!answers.includes(word)) answers.unshift(word);
      room.word = word;
      room.answers = answers;
      room.improvised = !!m.improvised;
      room.phase = 'playing';
      room.endsAt = Date.now() + room.settings.secs * 1000;
      broadcastState(room);
      broadcastFeed(room, 'sys', '', `Claude AI started drawing! (${room.settings.secs}s)`);
      scheduleTurnEnd(room);
      break;
    }
    case 'strokeStart': {
      const room = requireRoom(ws);
      if (!canDrawNow(room, ws.pid)) return;
      const st = m.stroke;
      if (!st || !Array.isArray(st.pts) || !st.pts.length) return;
      const clean = {
        color: String(st.color || '#1c1c30').slice(0, 20),
        size: Math.min(40, Math.max(1, Number(st.size) || 6)),
        eraser: !!st.eraser,
        pts: st.pts.slice(0, 20).map((p) => [Number(p[0]) || 0, Number(p[1]) || 0]),
      };
      room.activeStroke = clean;
      room.strokes.push(clean);
      if (room.strokes.length > 500) room.strokes.shift();
      relayCanvas(room, ws.pid, { t: 'strokeStart', stroke: clean });
      break;
    }
    case 'strokePts': {
      const room = requireRoom(ws);
      if (!canDrawNow(room, ws.pid) || !room.activeStroke) return;
      const pts = (Array.isArray(m.pts) ? m.pts : []).slice(0, 60).map((p) => [Number(p[0]) || 0, Number(p[1]) || 0]);
      if (!pts.length) return;
      for (const p of pts) {
        if (room.activeStroke.pts.length < 2000) room.activeStroke.pts.push(p);
      }
      relayCanvas(room, ws.pid, { t: 'strokePts', pts });
      break;
    }
    case 'strokeEnd': {
      const room = requireRoom(ws);
      if (!canDrawNow(room, ws.pid)) return;
      room.activeStroke = null;
      relayCanvas(room, ws.pid, { t: 'strokeEnd' });
      break;
    }
    case 'undo': {
      const room = requireRoom(ws);
      if (!canDrawNow(room, ws.pid)) return;
      room.activeStroke = null;
      room.strokes.pop();
      relayCanvas(room, ws.pid, { t: 'undo' });
      break;
    }
    case 'clear': {
      const room = requireRoom(ws);
      if (!canDrawNow(room, ws.pid)) return;
      room.activeStroke = null;
      room.strokes = [];
      relayCanvas(room, ws.pid, { t: 'clear' });
      break;
    }
    case 'guess': {
      const room = requireRoom(ws);
      handleGuess(room, ws.pid, m.text, false);
      break;
    }
    case 'aiGuess': {
      const room = requireHost(ws);
      if (room.settings.aiMode !== 'both') return;
      handleGuess(room, 'claude-ai', m.text, true);
      break;
    }
    case 'skip': {
      const room = requireRoom(ws);
      if (ws.pid !== room.drawerId && ws.pid !== room.hostId) throw new Error('Only the drawer or host can skip.');
      endTurn(room, 'skip');
      break;
    }
    default: throw new Error('Unknown message.');
  }
}

function onLeave(ws, explicit) {
  const room = ws.room;
  if (!room) return;
  const pid = ws.pid;
  ws.room = null; ws.pid = null;
  room.sockets.delete(pid);
  const p = room.players.find((x) => x.id === pid);
  if (!p) return;

  if (room.phase === 'lobby' && explicit) {
    room.players = room.players.filter((x) => x.id !== pid);
    broadcastFeed(room, 'sys', '', `${p.name} left.`);
  } else if (room.phase === 'lobby') {
    p.connected = false;
    clearTimeout(room.lobbyReapers.get(pid));
    room.lobbyReapers.set(pid, setTimeout(() => {
      room.lobbyReapers.delete(pid);
      if (room.phase === 'lobby' && !p.connected) {
        room.players = room.players.filter((x) => x.id !== pid);
        ensureHost(room);
        broadcastFeed(room, 'sys', '', `${p.name} left.`);
        broadcastState(room);
      }
    }, 60000));
  } else {
    p.connected = false;
    broadcastFeed(room, 'sys', '', `${p.name} disconnected.`);
    if ((room.phase === 'playing' || room.phase === 'choosing') && room.drawerId === pid) {
      endTurn(room, 'skip');
    } else if (room.phase === 'playing') {
      const expected = guesserIds(room);
      if (expected.length > 0 && expected.every((id) => room.guessedIds.has(id))) endTurn(room, 'all');
    }
  }
  ensureHost(room);
  if (!room.players.some((x) => !x.isAI && x.connected)) {
    clearTimeout(room.reaper);
    room.reaper = setTimeout(() => {
      if (!room.players.some((x) => !x.isAI && x.connected)) {
        clearTimeout(room.timer); clearTimeout(room.nextTimer);
        rooms.delete(room.code);
      }
    }, 10 * 60 * 1000);
  }
  broadcastState(room);
}

// ---------- Cloudflare quick tunnel ----------
function findCloudflared() {
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const candidates = [
    path.join(ROOT, 'tools', exe),
    path.join(ROOT, '..', 'Swippen', 'tools', exe),
    ...(process.platform === 'win32'
      ? [
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', exe),
          path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', exe),
          path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', exe),
        ]
      : ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/opt/homebrew/bin/cloudflared']),
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  return 'cloudflared';
}

function startTunnel() {
  if (HOSTED || NO_TUNNEL) { tunnelStatus = 'disabled'; return; }
  const bin = findCloudflared();
  tunnelStatus = 'starting';
  let child;
  try {
    child = spawn(bin, ['tunnel', '--url', `http://localhost:${PORT}`, '--no-autoupdate'], { windowsHide: true });
  } catch (_) { tunnelStatus = 'missing'; return; }
  child.on('error', () => { tunnelStatus = 'missing'; });
  child.on('exit', () => { if (tunnelStatus !== 'missing') tunnelStatus = 'stopped'; publicUrl = null; });
  const onData = (buf) => {
    const m = buf.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !publicUrl) {
      publicUrl = m[0];
      tunnelStatus = 'up';
      console.log(`  Internet link:  ${publicUrl}`);
      for (const room of rooms.values()) {
        for (const ws of room.sockets.values()) send(ws, { t: 'links', lan: lanUrl(), public: publicUrl, tunnel: tunnelStatus });
      }
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  process.on('exit', () => { try { child.kill(); } catch (_) {} });
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  Swictionary server is running (Node.js).');
  console.log(`  This computer: http://localhost:${PORT}`);
  if (lanUrl()) console.log(`  Local network: ${lanUrl()}`);
  startTunnel();
  setTimeout(() => {
    if (tunnelStatus !== 'up' && tunnelStatus !== 'disabled') {
      console.log('  Internet link:  (not available - cloudflared not found or still starting)');
    }
  }, 8000);
});
