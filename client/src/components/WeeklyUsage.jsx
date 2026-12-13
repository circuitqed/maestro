import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import useEscape from '../hooks/useEscape';
import ProviderIcon from './ProviderIcon';

/**
 * Weekly usage across every account: what each login carried, week by week, and
 * which agents drew on it.
 *
 * Plan usage shows how much of each plan's CURRENT window is left; this shows the
 * trend. Rows are login identities (a subscription signed in on four hosts is one
 * row), columns are Monday-start weeks in Pacific time. Dollars are tokens x list
 * price: on a subscription that is API-equivalent value, not a bill.
 */

// Account colours for the chart: distinct hues at similar lightness so no account
// reads as more important than another on the dark ground.
const COLORS = ['#7aa2f7', '#e0af68', '#9ece6a', '#bb9af7', '#f7768e', '#2ac3de', '#ff9e64', '#73daca', '#c0caf5', '#a9b1d6'];

const money = (v) => {
  if (v === null || v === undefined) return '—';
  if (v >= 1000) return `$${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`;
  if (v >= 100) return `$${Math.round(v)}`;
  return `$${v.toFixed(v >= 10 ? 0 : 2)}`;
};
const tokens = (n) => {
  if (!n) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
};
const weekLabel = (wk) => {
  const d = new Date(`${wk}T12:00:00Z`);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

function Chart({ weeks, accounts, color }) {
  const cols = [...weeks].reverse();               // oldest on the left
  const totals = cols.map((wk) => accounts.reduce((s, a) => s + ((a.weeks[wk] || {}).usd || 0), 0));
  const max = Math.max(1, ...totals);
  // Round the axis top to a readable step.
  const step = 10 ** Math.floor(Math.log10(max));
  const top = Math.ceil(max / step) * step;
  const W = 720, H = 180, L = 44, B = 22, T = 8;
  const bw = (W - L) / cols.length;
  const y = (v) => T + (H - T - B) * (1 - v / top);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img"
         aria-label="Dollars per week, stacked by account">
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line x1={L} x2={W} y1={y(top * f)} y2={y(top * f)} stroke="#374151" strokeWidth="1" />
          <text x={L - 6} y={y(top * f) + 4} textAnchor="end" fontSize="10" fill="#9ca3af">{money(top * f)}</text>
        </g>
      ))}
      {cols.map((wk, i) => {
        let acc = 0;
        const x = L + i * bw + bw * 0.18;
        const w = bw * 0.64;
        const current = i === cols.length - 1;
        return (
          <g key={wk}>
            {accounts.map((a) => {
              const v = (a.weeks[wk] || {}).usd || 0;
              if (!v) return null;
              const y0 = y(acc), y1 = y(acc + v);
              acc += v;
              return (
                <rect key={a.identity} x={x} y={y1} width={w} height={Math.max(0, y0 - y1)}
                      fill={color(a.identity)} opacity={current ? 0.55 : 0.9}>
                  <title>{`${a.name} · week of ${weekLabel(wk)}: ${money(v)}`}</title>
                </rect>
              );
            })}
            <text x={x + w / 2} y={y(totals[i]) - 4} textAnchor="middle" fontSize="10" fill="#d1d5db">
              {totals[i] ? money(totals[i]) : ''}
            </text>
            <text x={x + w / 2} y={H - 6} textAnchor="middle" fontSize="10" fill={current ? '#e5e7eb' : '#9ca3af'}>
              {current ? 'this wk' : weekLabel(wk)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function Detail({ account, week }) {
  const w = account.weeks[week];
  if (!w) return <div className="text-xs text-gray-500 px-3 py-2">No use that week.</div>;
  return (
    <div className="grid md:grid-cols-2 gap-4 px-3 py-3 bg-gray-900/60 text-xs">
      <div>
        <div className="text-gray-400 mb-1">Agents, week of {weekLabel(week)}</div>
        <table className="w-full tabular-nums">
          <tbody>
            {w.agents.slice(0, 15).map((g) => (
              <tr key={`${g.agent}@${g.host}`} className="border-t border-gray-800">
                <td className="py-0.5 pr-2 text-gray-200 truncate max-w-[14rem]">{g.agent}</td>
                <td className="py-0.5 pr-2 text-gray-500 hidden sm:table-cell">{g.host}</td>
                <td className="py-0.5 pr-2 text-right text-gray-200">{money(g.usd)}</td>
                <td className="py-0.5 text-right text-gray-500">{tokens(g.tokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {w.agents.length > 15 && <div className="text-gray-500 mt-1">+{w.agents.length - 15} more</div>}
      </div>
      <div>
        <div className="text-gray-400 mb-1">Models</div>
        <div className="overflow-x-auto"><table className="w-full tabular-nums">
          <thead>
            <tr className="text-gray-500">
              <th className="text-left font-normal">model</th>
              <th className="text-right font-normal pl-3 whitespace-nowrap">$</th>
              <th className="text-right font-normal pl-3 whitespace-nowrap">output</th>
              <th className="text-right font-normal pl-3 whitespace-nowrap">cache read</th>
              <th className="text-right font-normal pl-3 whitespace-nowrap">cache write</th>
            </tr>
          </thead>
          <tbody>
            {w.models.map((m) => (
              <tr key={m.model} className="border-t border-gray-800">
                <td className="py-0.5 pr-2 text-gray-200 whitespace-nowrap">{m.model}</td>
                <td className="py-0.5 text-right text-gray-200">{m.usd === null ? 'unpriced' : money(m.usd)}</td>
                <td className="py-0.5 text-right text-gray-400">{tokens(m.output)}</td>
                <td className="py-0.5 text-right text-gray-400">{tokens(m.cacheRead)}</td>
                <td className="py-0.5 text-right text-gray-400">{tokens(m.cacheWrite)}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
        <div className="text-gray-500 mt-1">{w.replies.toLocaleString()} replies · {tokens(w.tokens)} tokens</div>
      </div>
    </div>
  );
}

export default function WeeklyUsage({ onClose }) {
  const [data, setData] = useState(null);
  const [plans, setPlans] = useState({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(null);       // identity of the expanded row
  const [week, setWeek] = useState(null);       // week shown in the expanded row
  useEscape(onClose);

  const load = async (fresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const r = await fetch(`/api/usage/weekly${fresh ? '?fresh=1' : ''}`, { credentials: 'include' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      setData(j);
      if (j.refreshing) setTimeout(() => load(false), 20000);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // The live 7-day plan window, joined by identity. Optional: without it the
    // table still stands.
    fetch('/api/usage/plans?agents=0', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => j && setPlans(Object.fromEntries((j.plans || []).map((p) => [p.identity, p]))))
      .catch(() => {});
  }, []);

  const color = useMemo(() => {
    const ids = (data?.accounts || []).map((a) => a.identity);
    return (id) => COLORS[Math.max(0, ids.indexOf(id)) % COLORS.length];
  }, [data]);

  const weeks = data?.weeks || [];
  const cols = [...weeks].reverse();
  const accounts = data?.accounts || [];

  // Portalled to <body>, above every agent view (see PlanUsage).
  return createPortal(
    <>
      <div className="fixed inset-0 bg-black/60 z-[55]" onClick={onClose} />
      <div className="fixed inset-0 z-[55] flex items-start md:items-center justify-center p-0 md:p-6 pointer-events-none">
        <div className="pointer-events-auto bg-gray-800 border border-gray-700 md:rounded-lg w-full max-w-6xl h-full md:h-auto md:max-h-[90dvh] flex flex-col">
          <div className="flex items-start justify-between gap-3 p-4 border-b border-gray-700">
            <div className="min-w-0">
              <h2 className="text-white font-medium">Weekly usage</h2>
              <p className="text-xs text-gray-400 mt-0.5">
                Every account, week by week (Monday start, Pacific). Dollars are tokens × list price;
                on a subscription that is API-equivalent value, not a bill.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => load(true)}
                disabled={loading}
                className="text-xs px-2 py-1 rounded border border-gray-600 text-gray-300 hover:bg-gray-700 disabled:opacity-50"
              >
                {loading ? 'Scanning…' : 'Rescan'}
              </button>
              <button type="button" onClick={onClose} aria-label="Close" title="Close" className="flex items-center justify-center w-10 h-10 -my-2 -mr-2 md:w-auto md:h-auto md:my-0 md:mr-0 rounded text-gray-400 hover:text-white transition-colors">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>

          {error && (
            <div className="mx-4 mt-3 bg-red-900/50 border border-red-500 text-red-200 px-3 py-2 rounded text-sm">{error}</div>
          )}

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {loading && !data && (
              <div className="text-sm text-gray-400">Reading transcripts on every host… the first scan takes a minute or two.</div>
            )}

            {data && (
              <>
                <div className="overflow-x-auto"><div className="min-w-[600px]"><Chart weeks={weeks} accounts={accounts} color={color} /></div></div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs tabular-nums">
                    <thead>
                      <tr className="text-gray-400">
                        <th className="text-left font-normal py-1 pr-2">Account</th>
                        <th className="text-right font-normal py-1 px-1 whitespace-nowrap" title="The plan's live 7-day window">7-day now</th>
                        {cols.map((wk, i) => (
                          <th key={wk} className="text-right font-normal py-1 px-1 whitespace-nowrap">
                            {i === cols.length - 1 ? 'this wk' : weekLabel(wk)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {accounts.map((a) => {
                        const p = plans[a.identity];
                        const seven = p?.sevenDay?.utilization;
                        const isOpen = open === a.identity;
                        const rowMax = Math.max(1, ...cols.map((wk) => (a.weeks[wk] || {}).usd || 0));
                        return (
                          <React.Fragment key={a.identity}>
                            <tr
                              className={`border-t border-gray-700 cursor-pointer hover:bg-gray-700/40 ${isOpen ? 'bg-gray-700/40' : ''}`}
                              onClick={() => {
                                setOpen(isOpen ? null : a.identity);
                                setWeek(week && a.weeks[week] ? week : cols.slice().reverse().find((wk) => a.weeks[wk]) || cols[cols.length - 1]);
                              }}
                            >
                              <td className="py-1.5 pr-2 min-w-[14rem]">
                                <div className="flex items-center gap-2">
                                  <span className="w-2.5 h-2.5 rounded-sm flex-shrink-0" style={{ background: color(a.identity) }} />
                                  <ProviderIcon provider={a.provider} className="w-3.5 h-3.5" />
                                  <span className="text-gray-100 truncate max-w-[16rem]" title={a.identity}>{a.name}</span>
                                  <span className="text-[10px] uppercase tracking-wide px-1 rounded bg-gray-700 text-gray-300 whitespace-nowrap flex-shrink-0">
                                    {a.kind || a.provider}
                                  </span>
                                </div>
                                <div className="text-gray-500 pl-4">{a.hosts.join(', ')}</div>
                              </td>
                              <td className="text-right px-1 text-gray-300 whitespace-nowrap">
                                {typeof seven === 'number' ? `${Math.round(seven)}%` : p?.budget ? `${Math.round(p.budget.utilization)}% cap` : '—'}
                              </td>
                              {cols.map((wk) => {
                                const w = a.weeks[wk];
                                const v = w?.usd || 0;
                                return (
                                  <td
                                    key={wk}
                                    className={`text-right px-1 min-w-[3.5rem] ${isOpen && week === wk ? 'outline outline-1 outline-gray-400' : ''}`}
                                    title={w ? `${tokens(w.tokens)} tokens, ${w.replies.toLocaleString()} replies${w.unpricedTokens ? `, ${tokens(w.unpricedTokens)} unpriced` : ''}` : 'no use'}
                                    onClick={(e) => {
                                      if (!w) return;
                                      e.stopPropagation();
                                      setOpen(a.identity);
                                      setWeek(wk);
                                    }}
                                  >
                                    {/* A faint bar under the number, on the row's own scale, so a
                                        small account's busy week still stands out. Inside its own
                                        box: an absolute child of a <td> can escape the cell. */}
                                    <div className="relative whitespace-nowrap pb-1">
                                      <span className={v >= 0.005 ? 'text-gray-100' : 'text-gray-600'}>
                                        {!w ? '·' : v >= 0.005 ? money(v) : w.unpricedTokens ? '' : '<$0.01'}
                                        {w?.unpricedTokens ? <span className="text-amber-300">{v >= 0.005 ? '*' : `${tokens(w.unpricedTokens)}*`}</span> : null}
                                      </span>
                                      {v > 0 && (
                                        <span className="absolute right-0 bottom-0 h-1 rounded-sm opacity-60"
                                              style={{ width: `${(v / rowMax) * 100}%`, background: color(a.identity) }} />
                                      )}
                                    </div>
                                  </td>
                                );
                              })}
                            </tr>
                            {isOpen && week && (
                              <tr>
                                <td colSpan={cols.length + 2}><div className="sticky left-0 w-[calc(100vw-2rem)] md:w-auto"><Detail account={a} week={week} /></div></td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                      {/* Gemini logins: listed, never metered (agy writes no token counts).
                          A dash per week would read as zero use; one spanning note does not. */}
                      {(data.notMeteredAccounts || []).map((a) => {
                        const p = plans[a.identity];
                        const seven = p?.sevenDay?.utilization;
                        return (
                          <tr key={a.identity} className="border-t border-gray-700">
                            <td className="py-1.5 pr-2 min-w-[14rem]">
                              <div className="flex items-center gap-2">
                                <span className="w-2.5 h-2.5 flex-shrink-0" />
                                <ProviderIcon provider={a.provider} className="w-3.5 h-3.5" />
                                <span className="text-gray-300 truncate max-w-[16rem]" title={a.identity}>{a.name}</span>
                                <span className="text-[10px] uppercase tracking-wide px-1 rounded bg-gray-700 text-gray-300 whitespace-nowrap flex-shrink-0">gemini</span>
                              </div>
                              {/* Said here too: on a phone the week columns, and the note
                                  spanning them, are scrolled out of view. */}
                              <div className="text-gray-500 pl-4">{a.hosts.join(', ')} · <span className="italic">not metered</span></div>
                            </td>
                            <td className="text-right px-1 text-gray-300 whitespace-nowrap">
                              {typeof seven === 'number' ? `${Math.round(seven)}%` : '—'}
                            </td>
                            <td colSpan={cols.length} className="px-1 text-gray-500 italic">
                              {/* w-0 + min-w-full: wraps inside the width the week columns
                                  already have, instead of widening the table (a long agent
                                  list made it 3px wider than the Duo's screen). */}
                              <div className="w-0 min-w-full">
                                not metered: {a.reason}{a.agents.length ? ` · ${a.agents.join(', ')}` : ''}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                      <tr className="border-t-2 border-gray-600 text-gray-200">
                        <td className="py-1.5 pr-2">All accounts</td>
                        <td />
                        {cols.map((wk) => (
                          <td key={wk} className="text-right px-1">
                            {money(accounts.reduce((s, a) => s + ((a.weeks[wk] || {}).usd || 0), 0))}
                          </td>
                        ))}
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div className="text-xs text-gray-500 space-y-0.5">
                  <div>Click a row for its agents and models; click a cell to pick the week. <span className="text-amber-300">*</span> includes tokens of a model with no verified price.</div>
                  <div>{data.notMetered}.</div>
                  {data.hostsFailed?.length > 0 && (
                    <div className="text-amber-300">
                      Not scanned: {data.hostsFailed.map((h) => `${h.host} (${h.error})`).join('; ')}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="p-3 border-t border-gray-700 text-xs text-gray-500">
            Read from each host's transcripts ({data?.hostsScanned?.join(', ') || '…'}).
            {data?.checkedAt && <span className="ml-1">Scanned {new Date(data.checkedAt).toLocaleString()}{data.refreshing ? ', refreshing…' : ''}.</span>}
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
}
