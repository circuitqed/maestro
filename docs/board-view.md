# Board view (kanban for the fleet)

Dave, 2026-12-06: "a kanban sort of interface so I could track more agents at once and
track tasks as they happen". A fourth dashboard view beside Projects, Agents and Hosts.

## What others do (surveyed 2026-12-06)

- **Columns are attention states, not workflow phases.** Claude Code's `claude agents`
  (Ready for review / Needs input / Working / Completed), Codex `codex agents` (Need
  input / Working / Ready), Kanban Code, Nimbalyst, Superset, and Grok's "blocker queue"
  all sort by how urgently the human is needed. Working is deliberately the quietest.
- **Cards move by themselves**, from hooks, transcripts and PR state. Hand-moved columns
  go stale at fleet scale; Linear's agent cards that never registered "started" show it.
- **A one-line model summary on every card, and the QUESTION itself when blocked.**
  Claude Code's agent view does what Maestro's shepherd does. Critique of flag-only
  boards: "a needs-input flag still makes you open the transcript to see what's asked".
- **Act from the card**: peek, reply inline, pick a numbered option, approve/merge.
  Open the full chat only for permission dialogs and real work.
- **Review is the bottleneck, not spawning.** Several authors add WIP limits on purpose.
- **Card = agent vs card = task.** Agent cards are free and always truthful; task cards
  show throughput and history but need someone to create them. Maestro's agents are
  long-lived leads that do twenty things each, so a task board alone does not fit.
  Kanban Code's hybrid (a task links session/terminal/PR; unmatched sessions become
  cards) is the model for phase 2.
- **Missing everywhere and complained about: cost.** Marc Nuri's self-built board found
  context-window fill the best "where to look next" signal.

Links: code.claude.com/docs/en/agent-view, github.com/langwatch/kanban-code,
github.com/BloopAI/vibe-kanban, nimbalyst.com/blog/claude-code-session-kanban-organize-ai-agents,
blog.marcnuri.com/ai-coding-agent-dashboard, github.blog (mission control guide).

## Phase 1 (built 2026-12-06): card = agent

`client/src/components/BoardView.jsx`. Columns, all derived:

| Column | Rule |
|---|---|
| Needs you | Dashboard `bucket()` = waiting: a prompt widget, or a shepherd flag |
| Working | live status busy/running |
| Waiting on a job or agent | idle, shepherd status `waiting_on_job` / `waiting_on_other_agent` |
| Finished | idle, active in the last 24 h; older ones folded as "quiet" |

Stopped and unresponsive agents are a fold-out under the board. Search filters cards.
Cards: provider, name, project colour, host, age, the shepherd's todo (Needs you) and
summary (greyed "Earlier:" when the agent has moved on since the review), Chat,
Terminal, inline Reply (uses `/api/agents/:id/input`), Dismiss for a shepherd flag.
The board replaces the global "Needs you" section while it is shown (it is column 1).

**Opening a card** (desktop): the whole card opens the agent as an overlay over the
board (Layout.jsx `boardOverlay`), not the side panel, so the board keeps its width and
going back and forth is one key. Esc closes unless focus is in the terminal (Esc
interrupts Claude there) or in a composer holding a draft (first Esc blurs it). Backdrop
click and X close too. Phones keep the existing full-screen modal.

**Live question** on a Needs-you card stopped on a prompt: polled from the pane every 5 s
with ChatView's `parseActivePrompt`; a plain numbered select is answered from the card
(POST `/answer`), tabbed forms / multi-select / "type something" say "Open to answer".

## Phase 2 (next)

1. (done above)
2. (done) **Now line on Working cards**: `GET /api/shepherd/now?ids=` reads the last 200
   transcript lines on the agent's host and returns its newest action ("Running Bash:
   …" or the first line of its latest text), cached 12 s; the board polls it every 15 s
   for the Working column only. Free: no model. Claude transcripts only for now.
3. (done) **Context and spend on every card**: `GET /api/shepherd/stats?ids=` returns the
   newest main-thread reply's prompt size (input + cache read + cache write, i.e. what the
   next turn re-sends; cached 60 s) and `spendLast24h` (tokenSpend.js's script with the
   window set to 24 h; cached 10 min). Bar full at 400k, amber past 150k, red past 400k.
   Polled every 2 min; first load of ~76 agents takes ~16 s, then it is cached. Board is
   now the default view on a device with no saved choice.
4. **Tasks as a layer.** `agent_tasks` (agent-to-agent handoffs) as cards under their
   target agent, moving queued -> acknowledged -> completed/blocked. Then: each shepherd
   review that says work finished becomes a Done item, so the Finished column becomes a
   history of what got done today, not just who is idle.
5. **Group by** project / host as swimlanes (rows) across the same columns.
6. **Escalating notifications**: silent first, loud if still unanswered after N minutes,
   cleared when answered anywhere (Kanban Code).
