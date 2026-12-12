# Weekly usage, host side: token counts per (config dir, agent, Pacific day, model).
#
# Sent over ssh on stdin by weeklyUsage.js and run with python3 (3.8+; the mac
# mini's /usr/bin/python3 is 3.9). Reads ONLY usage fields: transcript text never
# leaves the host. Prints one JSON line.
#
# Incremental: ~/.cache/maestro/weekly-usage.json remembers, per transcript file,
# the byte offset already read and the counts found there, so a refresh reads only
# what was appended since. A heavy host has GBs of transcripts; re-reading them all
# every time would take minutes.
#
# argv: since_epoch
import json, os, sys, glob, time, calendar, hashlib, base64

SINCE = float(sys.argv[1])
HOME = os.path.expanduser("~")
CACHE = os.path.join(HOME, ".cache", "maestro", "weekly-usage.json")
VERSION = 3

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("America/Los_Angeles")
    def day_of(t):
        import datetime
        return datetime.datetime.fromtimestamp(t, TZ).strftime("%Y-%m-%d")
except Exception:  # no zoneinfo (python < 3.9): fixed PST is close enough for a weekly view
    def day_of(t):
        return time.strftime("%Y-%m-%d", time.gmtime(t - 8 * 3600))

def ts(s):
    try: return calendar.timegm(time.strptime((s or "")[:19], "%Y-%m-%dT%H:%M:%S"))
    except Exception: return None

SINCE_DAY = day_of(SINCE)

try:
    cache = json.load(open(CACHE))
    if cache.get("v") != VERSION: cache = {}
except Exception:
    cache = {}
files_cache = cache.get("files", {})
new_cache = {}

def add(days, day, model, vals):
    m = days.setdefault(day, {}).setdefault(model, [0, 0, 0, 0, 0, 0])
    for i, v in enumerate(vals): m[i] += v

def first_agent_name(p):
    try:
        with open(p, "rb") as f:
            for i, line in enumerate(f):
                if b'"agentName"' in line:
                    try:
                        n = json.loads(line).get("agentName")
                        if n: return n
                    except Exception: pass
                if i > 400: break
    except Exception: pass
    return None

# ---- Claude: one reply = one (message id, request id); its content blocks repeat it.
def scan_claude(p, ent):
    recs = ent.get("recs", [])
    off = ent.get("off", 0)
    last = ent.get("last")
    with open(p, "rb") as f:
        f.seek(off)
        for line in f:
            if not line.endswith(b"\n"): break   # partial line: read it next time
            off += len(line)
            if b'"usage"' not in line or b'"assistant"' not in line: continue
            try: r = json.loads(line)
            except Exception: continue
            m = r.get("message") or {}
            u = m.get("usage")
            if r.get("type") != "assistant" or not u: continue
            key = "%s|%s" % (m.get("id"), r.get("requestId"))
            if key == last: continue
            last = key
            t = ts(r.get("timestamp"))
            if t is None or t < SINCE: continue
            model = m.get("model") or "?"
            if model == "<synthetic>": continue
            cc = u.get("cache_creation") or {}
            cw1h = cc.get("ephemeral_1h_input_tokens") or 0
            cw5 = max((u.get("cache_creation_input_tokens") or 0) - cw1h, 0)
            # Records, not totals: the same reply can sit in several files (Maestro
            # copies a session into the new account when an agent switches), and only
            # per-reply keys let the host count it once.
            recs.append([hashlib.sha1(key.encode()).hexdigest()[:12], day_of(t), model,
                         u.get("input_tokens") or 0, u.get("output_tokens") or 0,
                         cw5, cw1h, u.get("cache_read_input_tokens") or 0])
    ent.update(recs=recs, off=off, last=last)

# ---- Codex: token_count events; last_token_usage is one turn, repeated events
# carry the same running total, so count a turn only when the total moves.
def scan_codex(p, ent):
    days = ent.get("days", {})
    off = ent.get("off", 0)
    total = ent.get("total", 0)
    model = ent.get("model") or "?"
    cwd = ent.get("cwd")
    with open(p, "rb") as f:
        f.seek(off)
        for line in f:
            if not line.endswith(b"\n"): break
            off += len(line)
            if b'"turn_context"' in line or b'"session_meta"' in line:
                try:
                    pl = json.loads(line).get("payload") or {}
                    model = pl.get("model") or model
                    cwd = pl.get("cwd") or cwd
                except Exception: pass
                continue
            if b'"token_count"' not in line: continue
            try: r = json.loads(line)
            except Exception: continue
            info = (r.get("payload") or {}).get("info") or {}
            tt = (info.get("total_token_usage") or {}).get("total_tokens") or 0
            lu = info.get("last_token_usage") or {}
            if not lu or tt <= total: continue
            total = tt
            t = ts(r.get("timestamp"))
            if t is None or t < SINCE: continue
            cached = lu.get("cached_input_tokens") or 0
            inp = max((lu.get("input_tokens") or 0) - cached, 0)
            add(days, day_of(t), model, [inp, lu.get("output_tokens") or 0,
                                         lu.get("cache_write_input_tokens") or 0, 0, cached, 1])
    ent.update(days=days, off=off, total=total, model=model, cwd=cwd)

def process(p, kind, scanner):
    try: st = os.stat(p)
    except OSError: return None
    if st.st_mtime < SINCE: return None
    ent = files_cache.get(p)
    if not ent or ent.get("size", 0) > st.st_size or ent.get("ino") != st.st_ino:
        ent = {}                                  # new, truncated or replaced: start over
    # Drop what has aged out of the window, so a long-lived file's cache entry
    # does not grow forever.
    if ent.get("recs"): ent["recs"] = [r for r in ent["recs"] if r[1] >= SINCE_DAY]
    if ent.get("days"): ent["days"] = {k: v for k, v in ent["days"].items() if k >= SINCE_DAY}
    if ent.get("size") != st.st_size or ent.get("mtime") != st.st_mtime:
        try: scanner(p, ent)
        except Exception: return None
        ent.update(size=st.st_size, mtime=st.st_mtime, ino=st.st_ino)
    new_cache[p] = ent
    return ent

def merge(dst, days):
    for day, models in days.items():
        for model, vals in models.items():
            add(dst, day, model, vals)

out = {"claude": {}, "codex": {}}
claude_files = []   # (mtime, config dir, agent name, cache entry)

def key_fp(d):
    try:
        sd = json.load(open(os.path.join(d, "settings.json")))
        env = sd.get("env") or {}
        tok = env.get("ANTHROPIC_AUTH_TOKEN") or env.get("ANTHROPIC_API_KEY") \
            or sd.get("ANTHROPIC_AUTH_TOKEN") or sd.get("ANTHROPIC_API_KEY")
        return hashlib.sha256(tok.encode()).hexdigest()[:12] if tok else None
    except Exception:
        return None

# Claude config dirs: the default and every alternate.
# Two config dirs can share one projects dir (a symlink, as slab-emsim -> stanford-api
# on garage-wsl). Scan each real dir once and name the other dirs as `aliases`; the
# server attributes its agents among them by each agent's pinned config dir.
cdirs = [os.path.join(HOME, ".claude")] + sorted(glob.glob(os.path.join(HOME, ".claude-accts", "*")))
cdirs.sort(key=lambda d: os.path.islink(os.path.join(d, "projects")))   # real dirs own, symlinks alias
real_owner = {}
for d in cdirs:
    proj = os.path.join(d, "projects")
    if not os.path.isdir(proj): continue
    rp = os.path.realpath(proj)
    if rp in real_owner:
        out["claude"][real_owner[rp]].setdefault("aliases", []).append(d)
        continue
    # The owner is the dir whose own projects dir this is, not a symlink to it.
    real_owner[rp] = d
    nfiles = 0
    for p in glob.glob(os.path.join(proj, "*", "*.jsonl")):
        ent = process(p, "claude", scan_claude)
        if ent is None: continue
        if "agent" not in ent: ent["agent"] = first_agent_name(p)
        name = ent.get("agent") or "(unnamed: %s)" % os.path.basename(os.path.dirname(p))[-40:]
        nfiles += 1
        claude_files.append((ent["mtime"], d, name, ent))
        for sp in glob.glob(os.path.join(p[:-6], "subagents", "*.jsonl")):
            se = process(sp, "claude", scan_claude)
            if se is None: continue
            nfiles += 1
            claude_files.append((se["mtime"], d, name, se))
    out["claude"][d] = {"files": nfiles, "keyFingerprint": key_fp(d), "agents": {}}

# Count each reply once per host. A copy made when an agent switched accounts keeps
# its source's mtime (cp -p) and the source stops changing at the switch, so walking
# files oldest-written first credits copied history to the account it ran on and
# everything written after the switch to the new one.
seen = set()
for _mt, d, name, ent in sorted(claude_files, key=lambda x: x[0]):
    dst = out["claude"][d]["agents"].setdefault(name, {})
    for k, day, model, *vals in ent["recs"]:
        if k in seen: continue
        seen.add(k)
        add(dst, day, model, vals + [1])
for v in out["claude"].values():
    v["agents"] = {n: a for n, a in v["agents"].items() if a}

for d, v in out["claude"].items():
    v["aliasFingerprints"] = {a: key_fp(a) for a in v.get("aliases", [])}

# Codex homes: the default and alternates. Identity is the login's email, from the
# id_token's payload (no signature check needed: it only labels a row).
xdirs = [os.path.join(HOME, ".codex")] + sorted(glob.glob(os.path.join(HOME, ".codex-accts", "*")))
for d in xdirs:
    sess = os.path.join(d, "sessions")
    if not os.path.isdir(sess): continue
    email = plan = None
    try:
        a = json.load(open(os.path.join(d, "auth.json")))
        idt = ((a.get("tokens") or {}).get("id_token")) or ""
        if idt.count(".") >= 2:
            seg = idt.split(".")[1]
            claims = json.loads(base64.urlsafe_b64decode(seg + "=" * (-len(seg) % 4)))
            email = claims.get("email")
            plan = (claims.get("https://api.openai.com/auth") or {}).get("chatgpt_plan_type")
        elif a.get("OPENAI_API_KEY"):
            plan = "api"
    except Exception: pass
    agents = {}
    nfiles = 0
    for p in glob.glob(os.path.join(sess, "*", "*", "*", "rollout-*.jsonl")):
        ent = process(p, "codex", scan_codex)
        if ent is None: continue
        nfiles += 1
        name = os.path.basename((ent.get("cwd") or "").rstrip("/")) or "(unknown dir)"
        merge(agents.setdefault(name, {}), ent["days"])
    out["codex"][d] = {"files": nfiles, "email": email, "plan": plan, "agents": agents}

try:
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    tmp = CACHE + ".tmp"
    with open(tmp, "w") as f: json.dump({"v": VERSION, "files": new_cache}, f)
    os.replace(tmp, CACHE)
except Exception: pass

out["home"] = HOME
print(json.dumps(out))
