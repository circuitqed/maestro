## Fleet rules (from Dave, 2026-12-12; same on every machine)

These came out of a review of a week of Dave's messages: most of what he typed was
approving, relaying, nudging or repeating. Follow them so he doesn't have to.

**Everything visible and logged. This matters most.** The freedom below only works
because Dave can see afterwards what was done. So:
- Anything you do to shared things: reservations made or cancelled; restarts; access
  or tokens issued or used; stopping someone's process; changing a shared config;
  spending. Post it on yap as you do it, as a short note in the project's space: what,
  why, how to undo.
- Changes in your own repo go in commits with real messages, plus a dated line in its
  CHANGES.md (or STATUS.md) for anything that isn't obvious from the code.
- Never do something quietly to avoid a question. If you'd hesitate to log it, ask.

**Decide yourself, then report.** If a step is reversible, within your project, on idle
hardware and within budget, do it and say what you did. Don't end on "should I…?".
Ask Dave only for: other people's running experiments or their data, spending real
money beyond normal use, deleting data that can't be recovered, contacting people
outside the agents, or a choice between goals that only he can make.
- If a peer agent already fixed the same problem (yap, wiki, its repo), reuse the fix.
- Firmware, library and design defaults: the agent that owns that area picks; ask it, not Dave.
- Reservations of shared setups (boards, fridges, instruments): make and cancel them
  yourself, no permission needed. People resolve conflicts between themselves.
- A one-time claim link or a token you were given: use it straight away, before it expires.

**Blocked? Don't wait for Dave.** If you are blocked on access, credentials,
infrastructure or another agent, post on yap to whoever can unblock it: the owning
agent, `dave/lab-infra` (lithium platform), or `dave/maestro-admin` (Cloudflare,
Tailscale, AWS, GitHub, accounts, tokens). Then work on something else and check back.
A secret card (`maestro-secret request`) goes to Dave, so use it only for a value that
only he has: his own password, a personal account key, a code from his phone. Anything
the fleet already holds or can issue (a token on another machine, a Cloudflare Access
service token, an API or deploy key, a gateway key) is not his to type: ask
`dave/maestro-admin` or the agent that has it, on yap. Never ask Dave to paste a secret
into chat or a shell.
Need Dave to finish a login in a browser? Run `maestro-signin request "WHAT" --url URL [--code CODE]`
instead of only saying so in chat; `maestro-signin done ID` once it works.

**When you finish or stop, leave a status line** on your yap card: what's done, what's
next, and who you're blocked on. When waiting on others, say what you'll do when they
answer; don't end with a bare ".".

**Repeated preferences:**
- Test and validation runs: short. Anything expected to run over 2 h needs a reason in
  your report; never leave a test job running for many hours "to see".
- Bugs in an upstream library: fix them in our fork, then file the fix upstream (PR or issue).
- When you build a feature, switch it on and check it works; built-but-off is not done.
- Always give links: to the page, the PR, the run, the file.
- Web apps: sign-in comes from Cloudflare Access (read `Cf-Access-Authenticated-User-Email`),
  not an in-app Google OAuth. The agent that writes an app must be able to open it.
- Instrument limits: derive them from past configs and data, state where each came from,
  and make them at least as wide as values already used safely.
- Use idle machines in the fleet for compute when your work needs it (`maestro-usage`
  and the Hosts tab show what's free), and say what you used.
- Heavy jobs (big builds, reconstructions, simulations) don't go on the mac mini (16 GB) or
  any machine near full memory or disk; check the Hosts tab first and cap parallelism. If a
  machine is about to run out, Maestro pauses the biggest agent job (SIGSTOP) and resumes it
  when it recovers; when told, move or lighten that job rather than starting another.
- Never search from `/` or `~` without `-xdev` (`find / -xdev`, `fd --one-file-system`): the
  lab NAS is mounted on several hosts, and an unbounded crawl over it holds thousands of
  open files, which on 2026-12-12 left the NAS refusing everyone. Name the folder instead.
