/**
 * "Do you trust this folder?" is answered by Maestro (Dave, 2026-12-14).
 *
 * Claude and Codex ask it on the first start in a directory, and again for a home
 * directory, whose answer Claude keeps for the session only. Every agent Maestro
 * starts runs in a directory Dave set up for it, so the question is always "yes", and
 * an agent left on it sits idle until someone opens it (arxiver did, highlighted on
 * "No, exit"). Two layers:
 *   - agentStart marks the directory trusted for the agent's account before launch
 *     (spawn.js pretrust / pretrustCodex), so the prompt usually never appears;
 *   - the monitor answers one that appears anyway (trustAnswer + agentMonitor).
 *
 * Only this prompt. Permission prompts, plan approvals, questions and model dialogs
 * are still Dave's: the pattern below needs the trust question AND a "Yes, I trust"
 * style option on screen, and gives up (null) when anything is ambiguous, e.g. a
 * narrow pane that cut the Yes option off.
 */

const QUESTION = /(do you trust|one you trust\?|accessing workspace:)/i;
const YES = /^(\d+[.)]\s*)?(yes, i trust this folder|yes, continue|yes, proceed|yes, i trust)/i;
const OPTION_START = /^❯\s*/;

/**
 * Keys that choose the trust option, or null when the pane isn't (unambiguously)
 * a trust prompt.
 * @param {string} pane - captured pane text
 * @returns {string[]|null}
 */
export function trustAnswer(pane) {
  const lines = String(pane || '')
    .split('\n')
    .map((l) => l.replace(/ /g, ' ').trim())
    .filter(Boolean)
    .slice(-30);
  const bare = lines.map((l) => l.replace(OPTION_START, ''));
  const yesIdx = bare.findIndex((l) => YES.test(l));
  if (yesIdx < 0) return null;
  const cursorIdx = lines.findIndex((l) => OPTION_START.test(l) && l.replace(OPTION_START, '').length > 0);
  if (cursorIdx < 0) return null;
  // The question must sit above the options, and no composer (its ─── rule) below
  // them: a reply that merely quotes the dialog is not the dialog.
  if (!lines.slice(0, Math.min(yesIdx, cursorIdx)).some((l) => QUESTION.test(l))) return null;
  if (lines.slice(cursorIdx).some((l) => /^[─━]{8,}/.test(l))) return null;

  const num = bare[yesIdx].match(/^(\d)[.)]/);
  if (num) return [num[1]];

  // Unnumbered list: move the cursor onto Yes, then confirm. Option lines are
  // adjacent, so the line distance is the number of steps; anything far apart is
  // not a list we understand.
  const delta = yesIdx - cursorIdx;
  if (Math.abs(delta) > 4) return null;
  const keys = [];
  for (let i = 0; i < Math.abs(delta); i++) keys.push(delta > 0 ? 'Down' : 'Up');
  keys.push('Enter');
  return keys;
}
