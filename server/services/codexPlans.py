# Codex accounts on this host and the plan windows each last reported.
#
# Runs ON the host (script on stdin), like weeklyUsage.py. Prints one JSON object:
#   {"home": $HOME, "accounts": [{dir, isDefault, email, plan, kind, keyFingerprint,
#     rateLimits: {primary, secondary, planType, asOfEpoch} | null, reason}]}
#
# What leaves the host: the login email and plan type (claims of the id_token, which
# only label a row), a 12-hex sha256 prefix of an API key (so the same key installed
# for Claude and for Codex is recognised as ONE cap), and the rate_limits record Codex
# itself writes into every rollout. Never a token, never transcript text.
import base64, glob, hashlib, json, os

HOME = os.path.expanduser("~")


def claims_of(idt):
    try:
        seg = idt.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(seg + "=" * (-len(seg) % 4)))
    except Exception:
        return {}


def find_rl(o, d=0):
    if d > 8:
        return None
    if isinstance(o, dict):
        if isinstance(o.get("rate_limits"), dict):
            return o["rate_limits"]
        for v in o.values():
            x = find_rl(v, d + 1)
            if x:
                return x
    elif isinstance(o, list):
        for v in o:
            x = find_rl(v, d + 1)
            if x:
                return x
    return None


def newest_rate_limits(home):
    # Newest rollout first; only the tail of a file is current, and these reach tens
    # of MB. Codex writes rate_limits on every token_count event of a ChatGPT login.
    files = glob.glob(os.path.join(home, "sessions", "*", "*", "*", "rollout-*.jsonl"))
    files.sort(key=lambda p: os.path.getmtime(p), reverse=True)
    for p in files[:5]:
        try:
            with open(p, "rb") as fh:
                fh.seek(0, 2)
                size = fh.tell()
                fh.seek(max(0, size - 400000))
                tail = fh.read().decode("utf-8", "replace")
        except Exception:
            continue
        for line in reversed(tail.split("\n")):
            if '"rate_limits"' not in line:
                continue
            try:
                rl = find_rl(json.loads(line))
            except Exception:
                continue
            if not rl or not isinstance(rl.get("primary"), dict):
                continue

            def win(w):
                if not isinstance(w, dict) or w.get("used_percent") is None:
                    return None
                return {"utilization": w.get("used_percent"),
                        "windowMinutes": w.get("window_minutes"),
                        "resetsAtEpoch": w.get("resets_at")}
            return {"primary": win(rl.get("primary")), "secondary": win(rl.get("secondary")),
                    "planType": rl.get("plan_type"),
                    "limitReached": rl.get("rate_limit_reached_type"),
                    "asOfEpoch": os.path.getmtime(p)}
    return None


homes = [os.path.join(HOME, ".codex")] + sorted(glob.glob(os.path.join(HOME, ".codex-accts", "*")))
out = []
for d in homes:
    if not os.path.isdir(d):
        continue
    row = {"dir": d, "isDefault": d == os.path.join(HOME, ".codex"), "email": None,
           "plan": None, "kind": None, "keyFingerprint": None, "rateLimits": None, "reason": None}
    try:
        a = json.load(open(os.path.join(d, "auth.json")))
    except Exception:
        a = None
    if a:
        idt = (a.get("tokens") or {}).get("id_token") or ""
        if idt.count(".") >= 2:
            c = claims_of(idt)
            row["email"] = c.get("email")
            row["plan"] = (c.get("https://api.openai.com/auth") or {}).get("chatgpt_plan_type")
            row["kind"] = "oauth"
        elif a.get("OPENAI_API_KEY"):
            row["kind"] = "api"
            row["keyFingerprint"] = hashlib.sha256(a["OPENAI_API_KEY"].encode()).hexdigest()[:12]
    # A gateway home (apiKeyAccount.js) keeps its key in a 0600 file read at launch.
    kf = os.path.join(d, "key")
    if not row["kind"] and os.path.isfile(kf):
        try:
            k = open(kf).read().strip()
            if k:
                row["kind"] = "api"
                row["keyFingerprint"] = hashlib.sha256(k.encode()).hexdigest()[:12]
        except Exception:
            pass
    if not row["kind"]:
        # No auth.json: never signed in, or (on a Mac) the login lives in the
        # keychain, where we do not look. Its rollouts still carry the windows.
        rl = newest_rate_limits(d)
        if rl:
            row["kind"] = "oauth"
            row["plan"] = rl.get("planType")
            row["rateLimits"] = rl
        else:
            row["kind"] = "none"
            row["reason"] = ("no auth.json (a Mac keeps the login in the keychain) and no rate_limits in recent rollouts"
                             if os.path.isdir(os.path.join(d, "sessions")) else "not signed in")
    elif row["kind"] == "oauth":
        row["rateLimits"] = newest_rate_limits(d)
        if not row["rateLimits"]:
            row["reason"] = "no rate_limits in recent rollouts"
    out.append(row)

print(json.dumps({"home": HOME, "accounts": out}))
