#!/usr/bin/env python3
"""
Swictionary multiplayer server (zero-dependency Python 3 stdlib fallback).
Matches server.js 1:1 (15s 3-word choice, optional server Claude proxy, /bug, /stats, PWA assets, cloudflared).
"""
import asyncio
import base64
import datetime
import hashlib
import html as html_lib
import json
import os
import random
import re
import secrets
import socket
import struct
import time
import urllib.error
import urllib.parse
import urllib.request

PORT = int(os.environ.get("PORT", "8777"))
ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, "public")
HOSTED = bool(os.environ.get("SWICTIONARY_HOSTED"))
NO_TUNNEL = bool(os.environ.get("SWICTIONARY_NO_TUNNEL"))
TIP_URL = (os.environ.get("TIP_URL") or "").strip() or None
BUG_KEY = (os.environ.get("BUG_KEY") or "").strip() or None
ANTHROPIC_KEY = (os.environ.get("ANTHROPIC_API_KEY") or "").strip() or None
AI_PASSCODE = (os.environ.get("AI_PASSCODE") or "").strip() or None
BUG_DIR = os.path.join(ROOT, "bugs")
STATS_FILE = os.path.join(ROOT, "stats", "stats.json")
CHOICE_SECS = 15

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
}

def _build_id():
    h = hashlib.sha1()
    try:
        with open(os.path.join(ROOT, "swictionary.html"), "rb") as f:
            h.update(f.read())
    except Exception:
        pass
    return h.hexdigest()[:12]

BUILD = _build_id()

WORDS = {
    "easy": [
        "dog","cat","sun","tree","house","car","fish","star","ball","cup",
        "hat","book","chair","apple","banana","flower","clock","shoe","boat","moon",
        "egg","door","spoon","sock","kite","heart","balloon","cloud","pizza","cake",
        "duck","frog","pig","bear","rabbit","bird","snake","bell","tent","pencil",
        "lamp","candle","ladder","rainbow","flag","sheep","lollipop","mountain"
    ],
    "medium": [
        "elephant","bicycle","guitar","penguin","rainbow","castle","dragon","pizza","robot","octopus",
        "lighthouse","windmill","campfire","helicopter","sandwich","turtle","mermaid","telescope","volcano","spider",
        "ladder","anchor","snail","whale","crab","snowman","umbrella","mushroom","butterfly","cactus",
        "ghost","diamond","cupcake","coffee mug","key","camera","gift","crown","lion","monkey",
        "fox","hedgehog","airplane","train","bridge","owl","chicken","mouse","ladybug","bee"
    ],
    "hard": [
        "tornado","ferris wheel","hot air balloon","roller coaster","beehive","waterfall","skeleton","jellyfish","chandelier","scarecrow",
        "hourglass","magnifying glass","birdcage","porcupine","cannon","stethoscope","drawbridge","iceberg","fountain","fireworks",
        "submarine","astronaut","trampoline","parachute","boomerang","saxophone","chameleon","platypus","seahorse","unicorn",
        "dragonfly","dinosaur","scissors","giraffe","dolphin","shark","rocket","compass","hammock","glacier"
    ],
}

public_url = None
tunnel_status = "off"
tunnel_proc = None
rooms = {}

def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "localhost"

def lan_url():
    return None if HOSTED else f"http://{lan_ip()}:{PORT}"

# ---------- Bugs & Stats ----------
STARTED_AT = datetime.datetime.now(datetime.timezone.utc).isoformat()
STAT_KEYS = ("rooms", "joins", "games", "turns", "gamesFinished", "aiCalls", "bugs")
bug_rate = {}
ai_rate = {}

def _load_stats():
    try:
        with open(STATS_FILE, "r", encoding="utf-8") as f:
            j = json.load(f)
            if isinstance(j, dict) and "days" in j:
                return j
    except Exception:
        pass
    return {"since": STARTED_AT, "days": {}, "totals": {k: 0 for k in STAT_KEYS}, "peakHumans": 0, "peakRooms": 0}

stats = _load_stats()

def save_stats():
    try:
        os.makedirs(os.path.dirname(STATS_FILE), exist_ok=True)
        with open(STATS_FILE, "w", encoding="utf-8") as f:
            json.dump(stats, f)
    except Exception:
        pass

def today_utc():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")

def bump(key, n=1):
    d = today_utc()
    if d not in stats["days"]:
        stats["days"][d] = {k: 0 for k in STAT_KEYS}
    stats["days"][d][key] = stats["days"][d].get(key, 0) + n
    stats["totals"][key] = stats["totals"].get(key, 0) + n
    for old in sorted(stats["days"].keys())[:-60]:
        stats["days"].pop(old, None)
    save_stats()

def live_counts():
    humans = 0
    playing = 0
    for r in rooms.values():
        humans += sum(1 for x in r.players if not x["isAI"] and x["connected"])
        if r.phase in ("choosing", "playing", "waiting_ai", "reveal"):
            playing += 1
    return {"rooms": len(rooms), "humans": humans, "playing": playing}

def note_peaks():
    c = live_counts()
    changed = False
    if c["humans"] > stats["peakHumans"]:
        stats["peakHumans"] = c["humans"]; changed = True
    if c["rooms"] > stats["peakRooms"]:
        stats["peakRooms"] = c["rooms"]; changed = True
    if changed:
        save_stats()

def stats_json():
    return {
        "build": BUILD, "serverStarted": STARTED_AT, "countingSince": stats["since"],
        "now": live_counts(),
        "today": stats["days"].get(today_utc(), {k: 0 for k in STAT_KEYS}),
        "totals": stats["totals"], "peakHumans": stats["peakHumans"], "peakRooms": stats["peakRooms"],
        "days": stats["days"],
    }

def stats_html(key):
    j = stats_json()
    e = lambda x: html_lib.escape(str(x if x is not None else 0))
    row = lambda lbl, v: (
        f"<tr><td>{e(lbl)}</td><td>{e(v.get('rooms',0))}</td><td>{e(v.get('joins',0))}</td>"
        f"<td>{e(v.get('games',0))}</td><td>{e(v.get('turns',0))}</td><td>{e(v.get('gamesFinished',0))}</td>"
        f"<td>{e(v.get('aiCalls',0))}</td><td>{e(v.get('bugs',0))}</td></tr>"
    )
    days = sorted(j["days"].keys(), reverse=True)[:30]
    day_rows = "".join(row(d, j["days"][d]) for d in days) or "<tr><td colspan=8>Nothing yet.</td></tr>"
    return f"""<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swictionary stats</title>
<style>body{{font-family:system-ui,sans-serif;background:#0f0f1a;color:#eef0ff;margin:0;padding:18px;max-width:820px}}h1,h2{{color:#2dd4bf}}
.now{{display:flex;gap:12px;flex-wrap:wrap}}.card{{background:#1b1b2c;border:1px solid #32324e;border-radius:12px;padding:12px 16px;min-width:120px}}.card b{{display:block;font-size:30px;color:#2dd4bf}}
table{{border-collapse:collapse;width:100%;font-size:14px}}th,td{{padding:6px 8px;text-align:right;border-bottom:1px solid #26263d}}th:first-child,td:first-child{{text-align:left}}th{{color:#9aa0c4;font-weight:600}}
.hint{{color:#9aa0c4;font-size:13px}}a{{color:#2dd4bf}}</style>
<h1>Swictionary stats</h1>
<div class="now"><div class="card"><b>{j['now']['rooms']}</b>rooms open</div><div class="card"><b>{j['now']['humans']}</b>people connected</div><div class="card"><b>{j['now']['playing']}</b>games in progress</div></div>
<p class="hint">Build {e(j['build'])}. Peak: {j['peakHumans']} people, {j['peakRooms']} rooms at once.</p>
<h2>Totals</h2>
<table><tr><th></th><th>Rooms</th><th>Joins</th><th>Games</th><th>Turns</th><th>Finished</th><th>AI calls</th><th>Bugs</th></tr>{row('Today (UTC)', j['today'])}{row('All time', j['totals'])}</table>
<h2>By day</h2>
<table><tr><th>Day</th><th>Rooms</th><th>Joins</th><th>Games</th><th>Turns</th><th>Finished</th><th>AI calls</th><th>Bugs</th></tr>{day_rows}</table>
<p class="hint"><a href="/stats.json?key={urllib.parse.quote(key)}">raw JSON</a> · <a href="/bugs?key={urllib.parse.quote(key)}">bug reports</a></p>"""

def bug_allowed(ip):
    now = time.time()
    arr = [t for t in bug_rate.get(ip, []) if now - t < 600]
    arr.append(now)
    bug_rate[ip] = arr
    return len(arr) <= 5

def ai_allowed(ip):
    now = time.time()
    arr = [t for t in ai_rate.get(ip, []) if now - t < 3600]
    if len(arr) >= 90:
        return False
    arr.append(now)
    ai_rate[ip] = arr
    return True

def save_bug(report, ip):
    rec = {"at": datetime.datetime.now(datetime.timezone.utc).isoformat(), "ip": ip, "build": BUILD, **report}
    line = json.dumps(rec)
    print(f"  BUG REPORT from {report.get('name','?')} in room {report.get('code','-')}: {str(report.get('text',''))[:300]}", flush=True)
    try:
        os.makedirs(BUG_DIR, exist_ok=True)
        with open(os.path.join(BUG_DIR, f"bugs-{rec['at'][:10]}.jsonl"), "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass

def list_bugs():
    try:
        files = sorted(f for f in os.listdir(BUG_DIR) if f.endswith(".jsonl"))
        return "".join(open(os.path.join(BUG_DIR, f), encoding="utf-8").read() for f in files)
    except Exception:
        return ""

# ---------- Word matching ----------
def norm(s):
    return re.sub(r"\s+", " ", re.sub(r"[^a-z ]", "", str(s or "").lower())).strip()

def singular(w):
    if w.endswith("ies") and len(w) > 3: return w[:-3] + "y"
    for suf in ("ses", "xes", "zes", "ches", "shes"):
        if w.endswith(suf) and len(w) > len(suf): return w[:-2]
    if w.endswith("s") and len(w) > 1: return w[:-1]
    return w

def matches(guess, target):
    g, t = norm(guess), norm(target)
    if not g or not t: return False
    if g == t: return True
    gs, ts = [singular(x) for x in g.split(" ")], [singular(x) for x in t.split(" ")]
    gj, tj = " ".join(gs), " ".join(ts)
    if gj == tj: return True
    if len(ts) == 1 and ts[0] in gs and len(ts[0]) >= 3: return True
    if len(gs) == 1 and gs[0] in ts and len(gs[0]) >= 3: return True
    if tj in gj and len(tj) >= 4: return True
    if gj in tj and len(gj) >= 4: return True
    return False

def edit_dist(a, b):
    m, n = len(a), len(b)
    if abs(m - n) > 2: return 99
    dp = list(range(m + 1))
    for j in range(1, n + 1):
        prev = dp[0]; dp[0] = j
        for i in range(1, m + 1):
            tmp = dp[i]
            dp[i] = prev if a[i - 1] == b[j - 1] else 1 + min(prev, dp[i], dp[i - 1])
            prev = tmp
    return dp[m]

def is_close_guess(guess, answers):
    g = norm(guess)
    if len(g) < 4: return False
    for a in answers:
        t = norm(a)
        if len(t) >= 4 and edit_dist(g, t) <= (2 if len(t) >= 7 else 1):
            return True
    return False

def mask_word(w):
    return re.sub(r"[A-Za-z]", "_", str(w or ""))

def clean_name(n):
    s = re.sub(r"[^\w \-'.]", "", str(n or "")).strip()[:16]
    if not s: raise ValueError("Please enter a name.")
    return s

LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
def new_code():
    while True:
        c = "".join(random.choice(LETTERS) for _ in range(4))
        if c not in rooms: return c

def uid():
    return secrets.token_hex(6)

# ---------- RFC 6455 WebSocket ----------
class WSConn:
    def __init__(self, reader, writer):
        self.reader = reader; self.writer = writer
        self.closed = False; self.room = None; self.pid = None

    def send_frame(self, opcode, payload=b""):
        if self.closed: return
        n = len(payload)
        header = bytearray([0x80 | opcode])
        if n < 126: header.append(n)
        elif n < 65536: header.append(126); header.extend(struct.pack("!H", n))
        else: header.append(127); header.extend(struct.pack("!Q", n))
        try: self.writer.write(bytes(header) + payload)
        except Exception: self.closed = True

    def send_json(self, obj):
        self.send_frame(0x1, json.dumps(obj, separators=(",", ":")).encode("utf-8"))

    def close(self):
        if not self.closed:
            try: self.send_frame(0x8, b"")
            except Exception: pass
            self.closed = True
            try: self.writer.close()
            except Exception: pass

    async def read_message(self):
        chunks = []; msg_opcode = None
        while True:
            hdr = await self.reader.readexactly(2)
            b1, b2 = hdr[0], hdr[1]
            fin = (b1 & 0x80) != 0
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            length = b2 & 0x7F
            if length == 126: length = struct.unpack("!H", await self.reader.readexactly(2))[0]
            elif length == 127: length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
            if length > 2 * 1024 * 1024: raise ValueError("Frame too large")
            mask = await self.reader.readexactly(4) if masked else None
            data = await self.reader.readexactly(length) if length else b""
            if masked and data:
                data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
            if opcode == 0x8: self.closed = True; return None
            if opcode == 0x9: self.send_frame(0xA, data); continue
            if opcode == 0xA: continue
            if opcode != 0x0: msg_opcode = opcode
            chunks.append(data)
            if fin:
                if msg_opcode == 0x1: return b"".join(chunks).decode("utf-8", errors="replace")
                chunks.clear(); msg_opcode = None

# ---------- Rooms ----------
class Room:
    def __init__(self, code, host_id):
        self.code = code
        self.host_id = host_id
        self.phase = "lobby"
        self.settings = {"gameMode": "ffa", "roundsPerPlayer": 2, "secs": 75, "diff": "mixed", "aiMode": "off"}
        self.players = []
        self.team_scores = {"teal": 0, "purple": 0, "coop": 0}
        self.sockets = {}
        self.used_words = set()
        self.turn_order = []
        self.turn_index = 0
        self.turn_token = 0
        self.drawer_id = None
        self.choices = []
        self.word = ""
        self.answers = []
        self.word_diff = ""
        self.improvised = False
        self.ends_at = 0
        self.guessed_ids = set()
        self.turn_guesser_pts = []
        self.strokes = []
        self.active_stroke = None
        self.last_reveal = None
        self.timer_handle = None
        self.next_handle = None
        self.reaper_handle = None
        self.lobby_reapers = {}

def next_balanced_team(room):
    teal = sum(1 for p in room.players if p.get("team") == "teal")
    purple = sum(1 for p in room.players if p.get("team") == "purple")
    return "teal" if teal <= purple else "purple"

def ensure_teams_balanced(room):
    for p in room.players:
        if p.get("team") not in ("teal", "purple"):
            p["team"] = next_balanced_team(room)

def sync_ai_player(room):
    want = room.settings["aiMode"] != "off"
    idx = next((i for i, p in enumerate(room.players) if p["isAI"]), -1)
    if want and idx < 0:
        room.players.append({"id": "claude-ai", "name": "Claude AI", "token": None, "score": 0, "solves": 0, "team": next_balanced_team(room), "connected": True, "isAI": True})
    elif not want and idx >= 0:
        room.players.pop(idx)

def ensure_host(room):
    if any(p["id"] == room.host_id and not p["isAI"] and p["connected"] for p in room.players): return
    h = next((p for p in room.players if not p["isAI"] and p["connected"]), None)
    if h: room.host_id = h["id"]

def room_view(room, pid):
    is_drawer = bool(pid and pid == room.drawer_id)
    drawer = next((p for p in room.players if p["id"] == room.drawer_id), None)
    me = next((p for p in room.players if p["id"] == pid), None)
    can_guess_role = (not is_drawer) and (room.settings["gameMode"] != "teams" or bool(me and drawer and me.get("team") == drawer.get("team")))
    reveal_word = room.phase in ("reveal", "gameover") or is_drawer or (pid in room.guessed_ids)
    return {
        "code": room.code,
        "phase": room.phase,
        "hostId": room.host_id,
        "settings": room.settings,
        "teamScores": room.team_scores,
        "players": [
            {"id": p["id"], "name": p["name"], "score": p["score"], "solves": p.get("solves", 0), "team": p.get("team", "teal"), "connected": p["connected"], "isAI": bool(p["isAI"]), "guessed": p["id"] in room.guessed_ids}
            for p in room.players
        ],
        "turnIndex": room.turn_index,
        "totalTurns": len(room.turn_order),
        "drawerId": room.drawer_id,
        "drawerName": drawer["name"] if drawer else "",
        "drawerTeam": drawer.get("team") if drawer else None,
        "drawerIsAI": bool(drawer and drawer["isAI"]),
        "canGuessRole": can_guess_role,
        "choices": room.choices if (room.phase == "choosing" and is_drawer) else None,
        "maskedWord": mask_word(room.word) if room.word else "",
        "secretWord": room.word if reveal_word else None,
        "wordDiff": room.word_diff,
        "endsAt": room.ends_at,
        "secs": CHOICE_SECS if room.phase == "choosing" else room.settings["secs"],
        "guessedIds": list(room.guessed_ids),
        "lastReveal": room.last_reveal,
        "turnToken": room.turn_token,
        "now": int(time.time() * 1000),
    }

def broadcast_state(room):
    for p in room.players:
        if p["isAI"]: continue
        ws = room.sockets.get(p["id"])
        if ws: ws.send_json({"t": "state", "s": room_view(room, p["id"])})

def broadcast_feed(room, kind, frm, text, pts=0):
    msg = {"t": "feed", "kind": kind, "from": frm, "text": text, "pts": pts}
    for ws in list(room.sockets.values()): ws.send_json(msg)

def relay_canvas(room, from_pid, msg):
    for pid, ws in list(room.sockets.items()):
        if pid != from_pid: ws.send_json(msg)

def pick_from_bucket(room, diff, ex):
    pool = [w for w in WORDS.get(diff, WORDS["easy"]) if w not in ex]
    fresh = [w for w in pool if w not in room.used_words] or pool
    if not fresh: return None
    w = random.choice(fresh)
    ex.add(w)
    return {"word": w, "diff": diff}

def pick_word_choices(room):
    d = room.settings["diff"]
    chosen = []; ex = set()
    if d == "mixed":
        for bucket in ("easy", "medium", "hard"):
            c = pick_from_bucket(room, bucket, ex)
            if c: chosen.append(c)
    else:
        for _ in range(3):
            c = pick_from_bucket(room, d, ex)
            if c: chosen.append(c)
    return chosen or [{"word": "house", "diff": "easy"}]

def guesser_ids(room):
    drawer = next((p for p in room.players if p["id"] == room.drawer_id), None)
    out = []
    for p in room.players:
        if p["id"] == room.drawer_id: continue
        if room.settings["gameMode"] == "teams" and drawer and p.get("team") != drawer.get("team"): continue
        if p["isAI"]:
            if room.settings["aiMode"] == "both": out.append(p["id"])
        elif p["connected"]:
            out.append(p["id"])
    return out

def cancel_handle(h):
    if h: h.cancel()

def start_game(room):
    sync_ai_player(room)
    ensure_teams_balanced(room)
    active = [p for p in room.players if p["isAI"] or p["connected"]]
    if len(active) < 2: raise ValueError("Need at least 2 players (or turn on Claude AI) to start.")
    cancel_handle(room.timer_handle); cancel_handle(room.next_handle)
    room.used_words.clear()
    room.team_scores = {"teal": 0, "purple": 0, "coop": 0}
    for p in room.players:
        p["score"] = 0; p["solves"] = 0
    room.turn_order = []
    if room.settings["gameMode"] == "teams":
        teal = [p for p in active if p.get("team") == "teal"]
        purple = [p for p in active if p.get("team") == "purple"]
        if len(teal) < 2 or len(purple) < 2:
            raise ValueError("Team mode needs at least 2 players on Team Teal and 2 on Team Purple.")
        per_team = max(len(teal), len(purple)) * room.settings["roundsPerPlayer"]
        for i in range(per_team):
            room.turn_order.append(teal[i % len(teal)]["id"])
            room.turn_order.append(purple[i % len(purple)]["id"])
    else:
        for _ in range(room.settings["roundsPerPlayer"]):
            for p in active: room.turn_order.append(p["id"])
    room.turn_index = 0
    bump("games")
    start_turn(room)

def start_turn(room):
    cancel_handle(room.timer_handle); cancel_handle(room.next_handle)
    while room.turn_index < len(room.turn_order):
        did = room.turn_order[room.turn_index]
        drawer = next((p for p in room.players if p["id"] == did and (p["isAI"] or p["connected"])), None)
        if drawer: break
        room.turn_index += 1
    if room.turn_index >= len(room.turn_order):
        room.phase = "gameover"; room.drawer_id = None; room.ends_at = 0
        bump("gamesFinished")
        broadcast_state(room)
        return

    room.turn_token += 1
    room.drawer_id = room.turn_order[room.turn_index]
    drawer = next(p for p in room.players if p["id"] == room.drawer_id)
    room.guessed_ids = set(); room.turn_guesser_pts = []; room.strokes = []; room.active_stroke = None
    room.last_reveal = None; room.improvised = False; room.choices = []; room.word = ""; room.answers = []
    bump("turns")
    for ws in list(room.sockets.values()): ws.send_json({"t": "canvasSync", "strokes": []})

    if drawer["isAI"]:
        room.phase = "waiting_ai"; room.word_diff = room.settings["diff"]; room.ends_at = 0
        broadcast_state(room)
        broadcast_feed(room, "sys", "", "Claude AI is picking something to draw…")
        host_ws = room.sockets.get(room.host_id)
        if host_ws: host_ws.send_json({"t": "aiNeedDrawing", "diff": room.settings["diff"], "turnToken": room.turn_token})
        else: end_turn(room, "skip")
        return

    room.choices = pick_word_choices(room)
    room.phase = "choosing"
    room.ends_at = int(time.time() * 1000) + CHOICE_SECS * 1000
    broadcast_state(room)
    broadcast_feed(room, "sys", "", f"{drawer['name']} is choosing a word… ({CHOICE_SECS}s)")
    tok = room.turn_token
    loop = asyncio.get_running_loop()
    def _auto_pick():
        if room.phase == "choosing" and room.turn_token == tok:
            commit_word_choice(room, 0)
    room.timer_handle = loop.call_later(CHOICE_SECS, _auto_pick)

def commit_word_choice(room, index):
    if room.phase != "choosing": return
    cancel_handle(room.timer_handle)
    idx = index if (isinstance(index, int) and 0 <= index < len(room.choices)) else 0
    pick = room.choices[idx] if room.choices else {"word": "house", "diff": "easy"}
    room.choices = []
    room.word = pick["word"]
    room.answers = [pick["word"]]
    room.word_diff = pick["diff"]
    room.used_words.add(pick["word"])
    room.phase = "playing"
    room.ends_at = int(time.time() * 1000) + room.settings["secs"] * 1000
    drawer = next((p for p in room.players if p["id"] == room.drawer_id), None)
    broadcast_state(room)
    broadcast_feed(room, "sys", "", f"{drawer['name'] if drawer else 'Drawer'} is drawing! ({room.settings['secs']}s)")
    schedule_turn_end(room)

def schedule_turn_end(room):
    cancel_handle(room.timer_handle)
    tok = room.turn_token
    delay = max(0.1, (room.ends_at - int(time.time() * 1000)) / 1000.0)
    loop = asyncio.get_running_loop()
    def _timeout():
        if room.phase == "playing" and room.turn_token == tok:
            end_turn(room, "timeout")
    room.timer_handle = loop.call_later(delay, _timeout)

def end_turn(room, reason):
    if room.phase not in ("choosing", "playing", "waiting_ai"): return
    cancel_handle(room.timer_handle); cancel_handle(room.next_handle)

    drawer_pts = 0
    drawer = next((p for p in room.players if p["id"] == room.drawer_id), None)
    if room.settings["gameMode"] == "ffa" and drawer and room.turn_guesser_pts:
        expected = max(len(room.turn_guesser_pts), len(guesser_ids(room)))
        solved = len(room.turn_guesser_pts)
        avg_pts = sum(x["pts"] for x in room.turn_guesser_pts) / solved
        mult = 1.1 if expected >= 2 else 0.85
        drawer_pts = round(avg_pts * (solved / expected) * mult)
        drawer["score"] += drawer_pts
        broadcast_feed(room, "hit", drawer["name"], f"🎨 {drawer['name']} (drawer) +{drawer_pts} ({solved}/{expected} guessed · avg {round(avg_pts)})", drawer_pts)

    room.phase = "reveal"; room.ends_at = 0; room.choices = []
    room.last_reveal = {"word": room.word, "reason": reason, "improvised": room.improvised, "drawerPts": drawer_pts}
    label = f"“{room.word}”" if room.word else "that turn"
    if reason == "all": broadcast_feed(room, "hit", "", f"Everyone guessed {label}!" if room.settings["gameMode"] == "ffa" else f"Solved! It was {label}!")
    elif reason == "skip": broadcast_feed(room, "sys", "", f"Turn skipped{(' — the word was ' + label) if room.word else ''}.")
    else: broadcast_feed(room, "sys", "", f"Time’s up! The word was {label}.")
    if room.improvised: broadcast_feed(room, "sys", "", "✨ Claude improvised this drawing.")
    broadcast_state(room)
    tok = room.turn_token
    loop = asyncio.get_running_loop()
    def _advance():
        if room.phase == "reveal" and room.turn_token == tok:
            room.turn_index += 1
            start_turn(room)
    room.next_handle = loop.call_later(3.5, _advance)

def handle_guess(room, guesser_id, text, is_ai):
    if room.phase != "playing": return
    if guesser_id == room.drawer_id or guesser_id in room.guessed_ids: return
    player = next((p for p in room.players if p["id"] == guesser_id), None)
    drawer = next((p for p in room.players if p["id"] == room.drawer_id), None)
    if not player: return
    if room.settings["gameMode"] == "teams" and drawer and player.get("team") != drawer.get("team"): return
    clean = str(text or "").strip()[:80]
    if not clean: return

    if any(matches(clean, a) for a in room.answers):
        room.guessed_ids.add(guesser_id)
        secs_left = max(0, round((room.ends_at - int(time.time() * 1000)) / 1000.0))
        player["solves"] = player.get("solves", 0) + 1

        if room.settings["gameMode"] == "coop":
            pts = 50 + secs_left
            room.team_scores["coop"] += pts
            player["score"] += pts
            broadcast_feed(room, "hit", player["name"], f"✓ {player['name']} nailed it! Team +{pts} (50 + {secs_left}s speed)", pts)
            broadcast_state(room)
            end_turn(room, "all")
            return

        if room.settings["gameMode"] == "teams":
            pts = 50 + secs_left
            team = drawer.get("team") if drawer else player.get("team", "teal")
            team_label = "Team Purple" if team == "purple" else "Team Teal"
            room.team_scores[team] = room.team_scores.get(team, 0) + pts
            player["score"] += pts
            broadcast_feed(room, "hit", player["name"], f"✓ {player['name']} got it for {team_label}! +{pts} (50 + {secs_left}s speed)", pts)
            broadcast_state(room)
            end_turn(room, "all")
            return

        place = len(room.guessed_ids)
        if place == 1: pts, plbl = 50 + secs_left, "1st"
        elif place == 2: pts, plbl = 35 + round(secs_left * 0.7), "2nd"
        else: pts, plbl = 25 + round(secs_left * 0.5), f"{place}th"
        player["score"] += pts
        room.turn_guesser_pts.append({"pid": guesser_id, "pts": pts})
        broadcast_feed(room, "hit", player["name"], f"✓ {player['name']} guessed it! +{pts} ({plbl} · {secs_left}s left)", pts)
        broadcast_state(room)
        expected = guesser_ids(room)
        if expected and all(gid in room.guessed_ids for gid in expected):
            end_turn(room, "all")
        return

    if is_ai:
        broadcast_feed(room, "ai", player["name"], f"Claude AI: “{clean}”")
        return
    if is_close_guess(clean, room.answers):
        ws = room.sockets.get(guesser_id)
        if ws: ws.send_json({"t": "feed", "kind": "close", "from": "", "text": f"🔥 “{clean}” is super close! Check spelling."})
        return
    broadcast_feed(room, "guess", player["name"], f"{player['name']}: {clean}")

def can_draw_now(room, pid):
    if room.phase != "playing": return False
    drawer = next((p for p in room.players if p["id"] == room.drawer_id), None)
    if not drawer: return False
    return (pid == room.host_id) if drawer["isAI"] else (pid == room.drawer_id)

def join_socket(ws, room, pid, token):
    ws.room = room; ws.pid = pid
    room.sockets[pid] = ws
    cancel_handle(room.reaper_handle)
    ws.send_json({"t": "joined", "pid": pid, "token": token, "code": room.code, "lan": lan_url(), "public": public_url, "tunnel": tunnel_status})
    ws.send_json({"t": "canvasSync", "strokes": room.strokes})
    broadcast_state(room)

def require_room(ws):
    if not ws.room: raise ValueError("You are not in a room.")
    return ws.room

def require_host(ws):
    room = require_room(ws)
    if room.host_id != ws.pid: raise ValueError("Only the host can do that.")
    return room

def handle_msg(ws, m):
    t = m.get("t")
    if t == "create":
        if ws.room: on_leave(ws, True)
        name = clean_name(m.get("name"))
        code = new_code(); pid, token = uid(), uid()
        room = Room(code, pid)
        room.players.append({"id": pid, "name": name, "token": token, "score": 0, "solves": 0, "team": "teal", "connected": True, "isAI": False})
        rooms[code] = room
        join_socket(ws, room, pid, token)
        bump("rooms"); bump("joins"); note_peaks()
        print(f"  Room {code} opened by {name}", flush=True)
        broadcast_feed(room, "sys", "", f"{name} created room {code}.")
    elif t == "join":
        if ws.room: on_leave(ws, True)
        code = str(m.get("code") or "").upper().strip()
        room = rooms.get(code)
        if not room: raise ValueError(f"No room found with code {code}.")
        name = clean_name(m.get("name"))
        tok = m.get("token")
        p = next((x for x in room.players if not x["isAI"] and tok and x["token"] == tok), None)
        if not p: p = next((x for x in room.players if not x["isAI"] and not x["connected"] and x["name"].lower() == name.lower()), None)
        if p:
            old = room.sockets.get(p["id"])
            if old and old is not ws: old.room = None; old.pid = None; old.close()
            p["connected"] = True
            cancel_handle(room.lobby_reapers.pop(p["id"], None))
            ensure_host(room)
            join_socket(ws, room, p["id"], p["token"])
            broadcast_feed(room, "sys", "", f"{p['name']} reconnected.")
            return
        if len([x for x in room.players if not x["isAI"]]) >= 8: raise ValueError("Room is full (8 players max).")
        if any(x["name"].lower() == name.lower() for x in room.players): raise ValueError("That name is already taken in this room.")
        pid, token = uid(), uid()
        room.players.append({"id": pid, "name": name, "token": token, "score": 0, "solves": 0, "team": next_balanced_team(room), "connected": True, "isAI": False})
        if room.phase in ("choosing", "playing", "reveal", "waiting_ai"): room.turn_order.append(pid)
        ensure_host(room)
        join_socket(ws, room, pid, token)
        bump("joins"); note_peaks()
        broadcast_feed(room, "sys", "", f"{name} joined the party!")
    elif t == "leave":
        on_leave(ws, True)
    elif t == "settings":
        room = require_host(ws)
        if room.phase != "lobby": raise ValueError("Settings can only be changed in the lobby.")
        s = room.settings; i = m.get("settings") or {}
        if i.get("gameMode") in ("ffa", "coop", "teams"): s["gameMode"] = i["gameMode"]
        if i.get("roundsPerPlayer") in (1, 2, 3): s["roundsPerPlayer"] = int(i["roundsPerPlayer"])
        if i.get("secs") in (45, 60, 75, 90): s["secs"] = int(i["secs"])
        if i.get("diff") in ("easy", "medium", "hard", "mixed"): s["diff"] = i["diff"]
        if i.get("aiMode") in ("off", "draw", "both"): s["aiMode"] = i["aiMode"]
        sync_ai_player(room); ensure_teams_balanced(room); broadcast_state(room)
    elif t == "setTeam":
        room = require_room(ws)
        if room.phase != "lobby": raise ValueError("Teams can only be changed in the lobby.")
        tid = m.get("id") or ws.pid
        if tid != ws.pid and room.host_id != ws.pid: raise ValueError("Only the host can move other players.")
        p = next((x for x in room.players if x["id"] == tid), None)
        if not p: return
        tm = m.get("team")
        p["team"] = tm if tm in ("teal", "purple") else ("purple" if p.get("team") == "teal" else "teal")
        broadcast_state(room)
    elif t == "removePlayer":
        room = require_host(ws)
        if room.phase != "lobby": raise ValueError("Players can only be removed in the lobby.")
        pid = m.get("id")
        idx = next((i for i, x in enumerate(room.players) if x["id"] == pid and not x["isAI"] and x["id"] != ws.pid), -1)
        if idx < 0: raise ValueError("Cannot remove that player.")
        p = room.players.pop(idx)
        sock = room.sockets.pop(p["id"], None)
        if sock: sock.send_json({"t": "kicked"}); sock.room = None; sock.pid = None
        broadcast_feed(room, "sys", "", f"{p['name']} was removed from the room.")
        broadcast_state(room)
    elif t == "start":
        room = require_host(ws)
        if room.phase not in ("lobby", "gameover"): raise ValueError("Game already in progress.")
        start_game(room)
    elif t == "backToLobby":
        room = require_host(ws)
        cancel_handle(room.timer_handle); cancel_handle(room.next_handle)
        room.phase = "lobby"; room.drawer_id = None; room.ends_at = 0; room.strokes = []; room.choices = []
        broadcast_state(room)
    elif t == "pickWord":
        room = require_room(ws)
        if room.phase != "choosing" or ws.pid != room.drawer_id: return
        commit_word_choice(room, int(m.get("index", 0)))
    elif t == "aiReady":
        room = require_host(ws)
        if room.phase != "waiting_ai" or m.get("turnToken") != room.turn_token: return
        word = str(m.get("word") or "").strip()[:40]
        if not word: end_turn(room, "skip"); return
        raw_ans = m.get("answers")
        answers = [str(a).strip() for a in raw_ans if str(a).strip()] if isinstance(raw_ans, list) else []
        if word not in answers: answers.insert(0, word)
        room.word = word; room.answers = answers; room.improvised = bool(m.get("improvised"))
        room.phase = "playing"; room.ends_at = int(time.time() * 1000) + room.settings["secs"] * 1000
        broadcast_state(room)
        broadcast_feed(room, "sys", "", f"Claude AI started drawing! ({room.settings['secs']}s)")
        schedule_turn_end(room)
    elif t == "strokeStart":
        room = require_room(ws)
        if not can_draw_now(room, ws.pid): return
        st = m.get("stroke")
        if not isinstance(st, dict) or not st.get("pts"): return
        clean = {
            "color": str(st.get("color") or "#1c1c30")[:20],
            "size": min(40, max(1, float(st.get("size") or 6))),
            "eraser": bool(st.get("eraser")),
            "pts": [[float(p[0]), float(p[1])] for p in st["pts"][:20]],
        }
        room.active_stroke = clean; room.strokes.append(clean)
        if len(room.strokes) > 500: room.strokes.pop(0)
        relay_canvas(room, ws.pid, {"t": "strokeStart", "stroke": clean})
    elif t == "strokePts":
        room = require_room(ws)
        if not can_draw_now(room, ws.pid) or not room.active_stroke: return
        pts = [[float(p[0]), float(p[1])] for p in (m.get("pts") or [])[:60]]
        if not pts: return
        for p in pts:
            if len(room.active_stroke["pts"]) < 2000: room.active_stroke["pts"].append(p)
        relay_canvas(room, ws.pid, {"t": "strokePts", "pts": pts})
    elif t == "strokeEnd":
        room = require_room(ws)
        if not can_draw_now(room, ws.pid): return
        room.active_stroke = None
        relay_canvas(room, ws.pid, {"t": "strokeEnd"})
    elif t == "undo":
        room = require_room(ws)
        if not can_draw_now(room, ws.pid): return
        room.active_stroke = None
        if room.strokes: room.strokes.pop()
        relay_canvas(room, ws.pid, {"t": "undo"})
    elif t == "clear":
        room = require_room(ws)
        if not can_draw_now(room, ws.pid): return
        room.active_stroke = None; room.strokes = []
        relay_canvas(room, ws.pid, {"t": "clear"})
    elif t == "guess":
        room = require_room(ws)
        handle_guess(room, ws.pid, m.get("text"), False)
    elif t == "aiGuess":
        room = require_host(ws)
        if room.settings["aiMode"] != "both": return
        handle_guess(room, "claude-ai", m.get("text"), True)
    elif t == "skip":
        room = require_room(ws)
        if ws.pid != room.drawer_id and ws.pid != room.host_id: raise ValueError("Only the drawer or host can skip.")
        end_turn(room, "skip")
    else:
        raise ValueError("Unknown message.")

def on_leave(ws, explicit):
    room = ws.room
    if not room: return
    pid = ws.pid; ws.room = None; ws.pid = None
    room.sockets.pop(pid, None)
    p = next((x for x in room.players if x["id"] == pid), None)
    if not p: return
    loop = asyncio.get_running_loop()
    if room.phase == "lobby" and explicit:
        room.players = [x for x in room.players if x["id"] != pid]
        broadcast_feed(room, "sys", "", f"{p['name']} left.")
    elif room.phase == "lobby":
        p["connected"] = False
        cancel_handle(room.lobby_reapers.pop(pid, None))
        def _reap_p():
            room.lobby_reapers.pop(pid, None)
            if room.phase == "lobby" and not p["connected"]:
                room.players = [x for x in room.players if x["id"] != pid]
                ensure_host(room)
                broadcast_feed(room, "sys", "", f"{p['name']} left.")
                broadcast_state(room)
        room.lobby_reapers[pid] = loop.call_later(60, _reap_p)
    else:
        p["connected"] = False
        broadcast_feed(room, "sys", "", f"{p['name']} disconnected.")
        if room.phase in ("playing", "choosing") and room.drawer_id == pid:
            end_turn(room, "skip")
        elif room.phase == "playing":
            expected = guesser_ids(room)
            if expected and all(gid in room.guessed_ids for gid in expected): end_turn(room, "all")
    ensure_host(room)
    if not any(not x["isAI"] and x["connected"] for x in room.players):
        cancel_handle(room.reaper_handle)
        def _reap_room():
            if not any(not x["isAI"] and x["connected"] for x in room.players):
                cancel_handle(room.timer_handle); cancel_handle(room.next_handle)
                rooms.pop(room.code, None)
        room.reaper_handle = loop.call_later(600, _reap_room)
    broadcast_state(room)

# ---------- HTTP helpers ----------
def _sync_anthropic(method, api_path, payload=None):
    url = "https://api.anthropic.com" + api_path
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "x-api-key": ANTHROPIC_KEY,
        "anthropic-version": "2023-06-01",
        **({"content-type": "application/json"} if data else {}),
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", errors="replace")

async def send_http(writer, status, content_type, body, extra_headers=None):
    if isinstance(body, str): body = body.encode("utf-8")
    headers = [f"HTTP/1.1 {status}", f"Content-Type: {content_type}", f"Content-Length: {len(body)}", "Connection: close"]
    if extra_headers: headers.extend(extra_headers)
    writer.write(("\r\n".join(headers) + "\r\n\r\n").encode("ascii") + body)
    await writer.drain()
    writer.close()

async def handle_client(reader, writer):
    try:
        req_line = await asyncio.wait_for(reader.readline(), timeout=15)
        if not req_line: writer.close(); return
        parts = req_line.decode("latin1").strip().split(" ")
        if len(parts) < 2: writer.close(); return
        method, target = parts[0], parts[1]
        headers = {}
        while True:
            line = await asyncio.wait_for(reader.readline(), timeout=15)
            if not line or line in (b"\r\n", b"\n"): break
            k, _, v = line.decode("latin1").partition(":")
            headers[k.strip().lower()] = v.strip()

        if headers.get("upgrade", "").lower() == "websocket" and "sec-websocket-key" in headers:
            key = headers["sec-websocket-key"]
            accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
            writer.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n".encode("ascii"))
            await writer.drain()
            ws = WSConn(reader, writer)
            async def pinger():
                while not ws.closed:
                    await asyncio.sleep(25)
                    if not ws.closed: ws.send_frame(0x9, b"ping")
            ping_task = asyncio.create_task(pinger())
            try:
                while not ws.closed:
                    raw = await ws.read_message()
                    if raw is None: break
                    try: m = json.loads(raw)
                    except Exception: continue
                    try:
                        handle_msg(ws, m)
                        await writer.drain()
                    except Exception as e:
                        ws.send_json({"t": "error", "msg": str(e)})
                        await writer.drain()
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                pass
            finally:
                ping_task.cancel(); ws.closed = True; on_leave(ws, False)
                try: writer.close()
                except Exception: pass
            return

        body_bytes = b""
        clen = int(headers.get("content-length") or 0)
        if clen > 0:
            if clen > 2 * 1024 * 1024:
                await send_http(writer, "413 Payload Too Large", "text/plain", "Too large"); return
            body_bytes = await asyncio.wait_for(reader.readexactly(clen), timeout=15)

        peer = writer.get_extra_info("peername")
        ip = (headers.get("x-forwarded-for") or (peer[0] if peer else "")).split(",")[0].strip()
        parsed = urllib.parse.urlsplit(target)
        pathname = urllib.parse.unquote(parsed.path)
        qs = urllib.parse.parse_qs(parsed.query)
        qkey = (qs.get("key") or [""])[0]

        if pathname == "/info":
            info = json.dumps({
                "ok": True, "lan": lan_url(), "public": public_url, "tunnel": tunnel_status, "port": PORT,
                "hosted": HOSTED, "tipUrl": TIP_URL, "build": BUILD,
                "serverAI": bool(ANTHROPIC_KEY), "serverAIPinRequired": bool(ANTHROPIC_KEY and AI_PASSCODE),
            })
            await send_http(writer, "200 OK", "application/json", info, ["Cache-Control: no-store"]); return

        if pathname == "/bug" and method == "POST":
            if not bug_allowed(ip):
                await send_http(writer, "429 Too Many Requests", "text/plain", "Too many reports. Please wait a bit."); return
            try: report = json.loads(body_bytes.decode("utf-8"))
            except Exception: await send_http(writer, "400 Bad Request", "text/plain", "Bad JSON"); return
            if not isinstance(report, dict) or not str(report.get("text") or "").strip():
                await send_http(writer, "400 Bad Request", "text/plain", "Empty report"); return
            report["text"] = str(report["text"])[:1500]
            save_bug(report, ip); bump("bugs")
            await send_http(writer, "200 OK", "application/json", '{"ok":true}'); return

        if pathname in ("/stats", "/stats.json"):
            if not BUG_KEY or qkey != BUG_KEY:
                await send_http(writer, "404 Not Found", "text/plain", "Not found"); return
            if pathname == "/stats.json":
                await send_http(writer, "200 OK", "application/json", json.dumps(stats_json(), indent=1), ["Cache-Control: no-store"]); return
            await send_http(writer, "200 OK", "text/html; charset=utf-8", stats_html(BUG_KEY), ["Cache-Control: no-store"]); return

        if pathname == "/bugs":
            if not BUG_KEY or qkey != BUG_KEY:
                await send_http(writer, "404 Not Found", "text/plain", "Not found"); return
            await send_http(writer, "200 OK", "text/plain; charset=utf-8", list_bugs() or "No bug reports since the server started.", ["Cache-Control: no-store"]); return

        if pathname == "/api/models" and method == "GET":
            if not ANTHROPIC_KEY:
                await send_http(writer, "404 Not Found", "application/json", json.dumps({"error": {"message": "Server Claude AI is not enabled."}})); return
            if AI_PASSCODE and headers.get("x-ai-passcode", "").strip() != AI_PASSCODE:
                await send_http(writer, "401 Unauthorized", "application/json", json.dumps({"error": {"message": "Invalid or missing AI passcode."}})); return
            code, resp_body = await asyncio.to_thread(_sync_anthropic, "GET", "/v1/models?limit=100")
            await send_http(writer, f"{code} OK", "application/json", resp_body); return

        if pathname == "/api/claude" and method == "POST":
            if not ANTHROPIC_KEY:
                await send_http(writer, "404 Not Found", "application/json", json.dumps({"error": {"message": "Server Claude AI is not enabled."}})); return
            if AI_PASSCODE and headers.get("x-ai-passcode", "").strip() != AI_PASSCODE:
                await send_http(writer, "401 Unauthorized", "application/json", json.dumps({"error": {"message": "Invalid or missing AI passcode."}})); return
            if not ai_allowed(ip):
                await send_http(writer, "429 Too Many Requests", "application/json", json.dumps({"error": {"message": "Hourly server AI limit reached."}})); return
            try: j = json.loads(body_bytes.decode("utf-8"))
            except Exception: await send_http(writer, "400 Bad Request", "text/plain", "Bad JSON"); return
            payload = {
                "model": str(j.get("model") or "claude-sonnet-5-5")[:64],
                "max_tokens": min(3000, max(16, int(j.get("max_tokens") or 24))),
                "messages": j.get("messages", [])[:2] if isinstance(j.get("messages"), list) else [],
            }
            bump("aiCalls")
            code, resp_body = await asyncio.to_thread(_sync_anthropic, "POST", "/v1/messages", payload)
            await send_http(writer, f"{code} OK", "application/json", resp_body); return

        rel = pathname.lstrip("/")
        if not rel or rel in ("index.html", "swictionary.html") or re.fullmatch(r"[A-Za-z]{4}", rel):
            with open(os.path.join(ROOT, "swictionary.html"), "rb") as f:
                await send_http(writer, "200 OK", "text/html; charset=utf-8", f.read(), ["Cache-Control: no-cache"])
            return

        pub = os.path.normpath(os.path.join(PUBLIC, rel))
        if pub.startswith(PUBLIC) and os.path.isfile(pub):
            ext = os.path.splitext(pub)[1].lower()
            with open(pub, "rb") as f:
                await send_http(writer, "200 OK", MIME.get(ext, "application/octet-stream"), f.read(), ["Cache-Control: no-cache"])
            return

        with open(os.path.join(ROOT, "swictionary.html"), "rb") as f:
            await send_http(writer, "200 OK", "text/html; charset=utf-8", f.read(), ["Cache-Control: no-cache"])
    except Exception:
        try: writer.close()
        except Exception: pass

# ---------- Cloudflare tunnel ----------
def find_cloudflared():
    exe = "cloudflared.exe" if os.name == "nt" else "cloudflared"
    cands = [
        os.path.join(ROOT, "tools", exe),
        os.path.normpath(os.path.join(ROOT, "..", "Swippen", "tools", exe)),
    ]
    if os.name == "nt":
        cands += [
            os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "cloudflared", exe),
            os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), "cloudflared", exe),
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "WinGet", "Links", exe),
        ]
    else:
        cands += ["/usr/local/bin/cloudflared", "/usr/bin/cloudflared", "/opt/homebrew/bin/cloudflared"]
    for c in cands:
        if c and os.path.isfile(c): return c
    return "cloudflared"

async def start_tunnel():
    global public_url, tunnel_status, tunnel_proc
    if HOSTED or NO_TUNNEL: tunnel_status = "disabled"; return
    bin_path = find_cloudflared()
    tunnel_status = "starting"
    creationflags = 0x08000000 if os.name == "nt" else 0
    try:
        tunnel_proc = await asyncio.create_subprocess_exec(
            bin_path, "tunnel", "--url", f"http://localhost:{PORT}", "--no-autoupdate",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, creationflags=creationflags,
        )
    except Exception:
        tunnel_status = "missing"; return

    async def watch():
        global public_url, tunnel_status
        pat = re.compile(rb"https://[a-z0-9-]+\.trycloudflare\.com")
        while True:
            line = await tunnel_proc.stdout.readline()
            if not line: break
            m = pat.search(line)
            if m and not public_url:
                public_url = m.group(0).decode("ascii")
                tunnel_status = "up"
                print(f"  Internet link:  {public_url}", flush=True)
                for room in list(rooms.values()):
                    for ws in list(room.sockets.values()):
                        ws.send_json({"t": "links", "lan": lan_url(), "public": public_url, "tunnel": tunnel_status})
        if tunnel_status != "missing": tunnel_status = "stopped"
        public_url = None
    asyncio.create_task(watch())

async def main():
    srv = await asyncio.start_server(handle_client, "0.0.0.0", PORT)
    print("", flush=True)
    print("  Swictionary server is running (Python).", flush=True)
    print(f"  This computer: http://localhost:{PORT}", flush=True)
    if lan_url(): print(f"  Local network: {lan_url()}", flush=True)
    await start_tunnel()
    try:
        async with srv: await srv.serve_forever()
    finally:
        if tunnel_proc and tunnel_proc.returncode is None:
            try: tunnel_proc.terminate()
            except Exception: pass

if __name__ == "__main__":
    try: asyncio.run(main())
    except KeyboardInterrupt: print("\n  Server stopped.")
