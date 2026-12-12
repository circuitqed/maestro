import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../context/AppContext';
import AgentRow from './AgentRow';
import ProviderIcon from './ProviderIcon';
import { iconProvider } from '../lib/providerCaps';

/**
 * The fleet by machine, rather than by project or by agent.
 *
 * This is the axis the other two views cannot show. When something is wrong it is
 * usually wrong per HOST — a box that stopped answering, a disk filling, a plan
 * pinned to one machine — and answering "what is on garage-wsl right now?" meant
 * reading the host column of a long agent list.
 *
 * It also owns host shells, because that is what you actually want during setup and
 * recovery: a terminal on a specific machine, now, without inventing a project to
 * hang it from. Host shells are deliberately created with NO project — they are
 * utilities, not work, and forcing them into a project misfiles them in every other
 * view.
 */

// ---- Machine stats -------------------------------------------------------------
// Polled every few seconds while this tab is open (and visible); the server caches
// for a few seconds too, since each measurement samples CPU for a second.
const STATS_POLL_MS = 5000;

const GB = 1024 ** 3;
const fmtBytes = (b) => {
  if (!Number.isFinite(b)) return '–';
  if (b >= 1024 * GB) return `${(b / (1024 * GB)).toFixed(1)} TB`;
  if (b >= 10 * GB) return `${Math.round(b / GB)} GB`;
  return `${(b / GB).toFixed(1)} GB`;
};
const fmtUptime = (s) => {
  if (!Number.isFinite(s) || s < 0) return null;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${Math.floor((s % 3600) / 60)}m`;
};
// Semantic, not decorative: the bar turns amber, then red, as headroom runs out.
const tone = (pct) => (pct >= 90 ? 'bg-red-500' : pct >= 75 ? 'bg-amber-500' : 'bg-emerald-500');

function Meter({ label, pct, value, title }) {
  const p = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  return (
    <div className="grid grid-cols-[3.5rem_1fr_9.5rem] items-center gap-2 text-xs" title={title}>
      <span className="text-gray-500 truncate">{label}</span>
      <div className="h-1.5 rounded-full bg-gray-700 overflow-hidden">
        <div className={`h-full rounded-full ${tone(p)}`} style={{ width: `${p}%` }} />
      </div>
      <span className="text-gray-300 tabular-nums whitespace-nowrap text-right truncate">{value}</span>
    </div>
  );
}

function HostStats({ stats }) {
  if (!stats) return <div className="mb-3 text-xs text-gray-600">measuring…</div>;
  if (stats.error) return <div className="mb-3 text-xs text-gray-500">stats unavailable — {stats.error}</div>;
  const memUsed = stats.memTotal - stats.memAvail;
  const swapUsed = (stats.swapTotal || 0) - (stats.swapFree || 0);
  const load = stats.load || [];
  const loadNote = load.length ? `load ${load.map((x) => x.toFixed(1)).join(' ')}` : '';
  return (
    <div className="mb-3 space-y-1.5">
      <Meter
        label="CPU"
        pct={stats.cpuPct}
        value={`${Math.round(stats.cpuPct ?? 0)}% · ${stats.ncpu} cores`}
        title={`${loadNote} (1, 5, 15 min) on ${stats.ncpu} cores`}
      />
      <Meter
        label="Memory"
        pct={(100 * memUsed) / stats.memTotal}
        value={`${fmtBytes(memUsed)} / ${fmtBytes(stats.memTotal)}`}
        title={`${fmtBytes(stats.memAvail)} available`}
      />
      {stats.swapTotal > 0 && (
        <Meter
          label="Swap"
          pct={(100 * swapUsed) / stats.swapTotal}
          value={`${fmtBytes(swapUsed)} / ${fmtBytes(stats.swapTotal)}`}
        />
      )}
      {(stats.disks || []).map((d) => (
        <Meter
          key={d.mount}
          label={(stats.disks.length > 1 ? d.mount : 'Disk')}
          pct={(100 * (d.size - d.avail)) / d.size}
          value={`${fmtBytes(d.avail)} free / ${fmtBytes(d.size)}`}
          title={`${d.mount}`}
        />
      ))}
      {(stats.gpus || []).map((g, i) => (
        <Meter
          key={i}
          label={stats.gpus.length > 1 ? `GPU ${i}` : 'GPU'}
          pct={g.util}
          value={`${g.util}% · ${fmtBytes(g.memUsed)} / ${fmtBytes(g.memTotal)}`}
          title={g.name}
        />
      ))}
      <div className="text-[11px] text-gray-500 tabular-nums">
        {loadNote}
        {fmtUptime(stats.uptimeS) && <span> · up {fmtUptime(stats.uptimeS)}</span>}
        {stats.wsl && <span> · WSL</span>}
      </div>
    </div>
  );
}

function useHostStats() {
  const [stats, setStats] = useState({});
  useEffect(() => {
    let stop = false;
    let timer = null;
    const load = async () => {
      if (document.visibilityState === 'visible') {
        try {
          const res = await fetch('/api/hosts/stats');
          if (res.ok && !stop) setStats(await res.json());
        } catch { /* keep the last reading */ }
      }
      if (!stop) timer = setTimeout(load, STATS_POLL_MS);
    };
    load();
    return () => { stop = true; clearTimeout(timer); };
  }, []);
  return stats;
}

// Chunked like the chat uploader, and for the same reason: Cloudflare kills any
// request whose origin has not answered in ~100s, so a single-shot upload is capped
// by whatever fits in 100s of the uplink -- not by file size.
const CHUNK = 2 * 1024 * 1024;

async function uploadToHost(hostId, file, onProgress) {
  let offset = 0;
  let uploadId = null;
  while (offset < file.size) {
    const slice = file.slice(offset, Math.min(offset + CHUNK, file.size));
    const qs = new URLSearchParams({ name: file.name, offset: String(offset), total: String(file.size) });
    if (uploadId) qs.set('uploadId', uploadId);
    const res = await fetch(`/api/hosts/${hostId}/upload?${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
    });
    const data = await res.json().catch(() => ({}));
    // 409 means our offset disagreed with the server's; it tells us the truth, so
    // treat it as progress rather than failure.
    if (!res.ok && !(res.status === 409 && typeof data.received === 'number')) {
      throw new Error(data.error || `Upload failed (${res.status})`);
    }
    if (data.uploadId) uploadId = data.uploadId;
    offset = typeof data.received === 'number' ? data.received : offset + slice.size;
    if (onProgress) onProgress(offset, file.size);
    if (data.complete) return data;
  }
  throw new Error('Upload ended early — the server received fewer bytes than the file holds');
}

const STATUS = {
  online: { dot: 'bg-emerald-500', text: 'text-emerald-300', label: 'online' },
  offline: { dot: 'bg-red-500', text: 'text-red-300', label: 'offline' },
  unknown: { dot: 'bg-gray-500', text: 'text-gray-400', label: 'unknown' },
};

function HostCard({ host, agents, onAddShell, onTest, busy, stats }) {
  const [adding, setAdding] = useState(false);
  const [testing, setTesting] = useState(false);
  const [err, setErr] = useState(null);
  const [drag, setDrag] = useState(false);
  const [sending, setSending] = useState(null); // {name, pct} while uploading
  const [sent, setSent] = useState(null);

  // The local host has no ssh_target and is reachable by definition — the server is
  // running on it — so it never carries a meaningful status.
  const isLocal = !host.ssh_target;
  const st = STATUS[isLocal ? 'online' : (host.status || 'unknown')] || STATUS.unknown;

  const shells = agents.filter((a) => (a.config?.provider || '') === 'shell');
  const others = agents.filter((a) => (a.config?.provider || '') !== 'shell');
  const live = others.filter((a) => ['running', 'busy', 'idle'].includes(a.status)).length;

  const add = async () => {
    setAdding(true);
    setErr(null);
    try {
      await onAddShell(host);
    } catch (e) {
      setErr(e.message || 'Could not add shell');
    } finally {
      setAdding(false);
    }
  };

  const send = async (files) => {
    const list = Array.from(files || []);
    if (!list.length) return;
    setErr(null); setSent(null);
    try {
      for (const f of list) {
        setSending({ name: f.name, pct: 0 });
        const r = await uploadToHost(host.id, f, (done, tot) =>
          setSending({ name: f.name, pct: Math.round((done / tot) * 100) }));
        setSent(r.absPath || r.path);
      }
    } catch (e) {
      setErr(e.message || 'Upload failed');
    } finally {
      setSending(null);
    }
  };

  const test = async () => {
    setTesting(true);
    setErr(null);
    try {
      await onTest(host.id);
    } catch (e) {
      setErr(e.message || 'Test failed');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      onDragOver={(e) => { e.preventDefault(); if (!drag) setDrag(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDrag(false); }}
      onDrop={(e) => { e.preventDefault(); setDrag(false); send(e.dataTransfer?.files); }}
      className={`bg-gray-800 border rounded-lg p-4 transition-colors ${
        drag ? 'border-sky-500 bg-sky-500/5' : 'border-gray-700'
      }`}
    >
      {/* Phones: the buttons take a second row, so the host name gets the full width
          instead of truncating beside three buttons. */}
      <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between md:gap-3 mb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${st.dot}`} title={st.label} />
            <h3 className="text-white font-medium truncate">{host.name}</h3>
            {host.os === 'windows' && <span className="px-1.5 py-0.5 rounded bg-sky-900/60 border border-sky-700 text-sky-200 text-[10px] leading-none flex-shrink-0" title="Windows host: PowerShell over SSH, psmux for tmux">Windows</span>}
            <span className={`text-xs ${st.text}`}>{isLocal ? 'local' : st.label}</span>
          </div>
          <div className="text-xs text-gray-500 mt-0.5 truncate">
            {isLocal ? 'this machine — Maestro runs here' : host.ssh_target}
            {host.default_root && <span className="text-gray-600"> · {host.default_root}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 md:gap-1.5 md:flex-shrink-0">
          {!isLocal && (
            <button
              type="button"
              onClick={test}
              disabled={testing || busy}
              className="inline-flex items-center min-h-[36px] md:min-h-0 text-xs px-3 md:px-2 py-1 rounded border border-gray-600 text-gray-300 hover:bg-gray-700 disabled:opacity-50"
            >
              {testing ? 'Testing…' : 'Test'}
            </button>
          )}
          <label
            title={`Send a file to ${host.name}`}
            className="inline-flex items-center min-h-[36px] md:min-h-0 text-xs px-3 md:px-2 py-1 rounded border border-gray-600 text-gray-300 hover:bg-gray-700 cursor-pointer"
          >
            Send file
            <input
              type="file"
              multiple
              className="hidden"
              onChange={(e) => { send(e.target.files); e.target.value = ''; }}
            />
          </label>
          <button
            type="button"
            onClick={add}
            disabled={adding || busy}
            title={`Open a new shell on ${host.name}`}
            className="inline-flex items-center min-h-[36px] md:min-h-0 text-xs px-3 md:px-2 py-1 rounded bg-sky-600/80 text-white hover:bg-sky-600 disabled:opacity-50"
          >
            {adding ? 'Starting…' : '+ Shell'}
          </button>
        </div>
      </div>

      <HostStats stats={stats} />

      {err && (
        <div className="mb-2 text-xs text-red-300 bg-red-500/10 border border-red-500/40 rounded px-2 py-1">
          {err}
        </div>
      )}

      {sending && (
        <div className="mb-2 text-xs text-sky-300 tabular-nums">
          sending {sending.name} — {sending.pct}%
        </div>
      )}
      {sent && !sending && (
        <div className="mb-2 text-xs text-emerald-300 break-all">landed at {sent}</div>
      )}

      <div className="flex items-center gap-3 text-xs text-gray-400 mb-2">
        <span>{agents.length} agent{agents.length === 1 ? '' : 's'}</span>
        {live > 0 && <span className="text-green-300">{live} up</span>}
        {shells.length > 0 && <span className="text-sky-300">{shells.length} shell{shells.length === 1 ? '' : 's'}</span>}
      </div>

      {shells.length > 0 && (
        <div className="space-y-1">
          {shells.map((a) => <AgentRow key={a.id} agent={a} />)}
        </div>
      )}

      {others.length > 0 && (
        <details className="mt-2 group">
          <summary className="text-xs text-gray-500 cursor-pointer hover:text-gray-300 select-none">
            {others.length} other agent{others.length === 1 ? '' : 's'} on this host
          </summary>
          <div className="mt-1.5 space-y-1">
            {others.map((a) => (
              <div key={a.id} className="flex items-center gap-2 text-xs text-gray-400 px-2 py-1">
                <ProviderIcon provider={iconProvider(a.config)} className="w-3 h-3 flex-shrink-0" />
                <span className="truncate">{a.name}</span>
                <span className="text-gray-600">{a.status}</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

export default function HostsView() {
  const { hosts, agents, createAgent, startAgent, openAgentView, testHost, loadAgents } = useApp();
  const [busy, setBusy] = useState(false);
  const stats = useHostStats();

  const byHost = useMemo(() => {
    const m = new Map();
    for (const h of hosts) m.set(h.id, []);
    for (const a of agents) {
      // host_id null => the local host. Find it by its missing ssh_target rather
      // than by a hardcoded id, which would break on a renamed or reseeded row.
      const localId = (hosts.find((h) => !h.ssh_target) || {}).id;
      const key = a.host_id ?? localId;
      if (m.has(key)) m.get(key).push(a);
    }
    return m;
  }, [hosts, agents]);

  /**
   * Create a shell on this host and open it.
   *
   * No projectId: a host shell is a tool, not project work. The name is suffixed
   * so a second shell on the same host doesn't collide — the server also de-dupes
   * session names against sessions already on the host, so this can't adopt a
   * stranger's tmux session.
   */
  const addShell = async (host) => {
    setBusy(true);
    try {
      const existing = agents.filter(
        (a) => (a.config?.provider || '') === 'shell' && (a.host_id ?? null) === (host.ssh_target ? host.id : null)
      ).length;
      const name = existing === 0 ? `${host.name}-shell` : `${host.name}-shell-${existing + 1}`;
      const created = await createAgent({
        name,
        hostId: host.ssh_target ? host.id : null,
        config: { provider: 'shell' },
        // Start where the host says agents belong; the server creates it if absent.
        workingDir: host.default_root || undefined,
      });
      if (created && created.id) {
        await startAgent(created.id);
        await loadAgents();
        openAgentView({ ...created, screen_session: created.screen_session }, 'terminal');
      }
      return created;
    } finally {
      setBusy(false);
    }
  };

  if (!hosts.length) {
    return <div className="text-sm text-gray-400">No hosts configured yet.</div>;
  }

  // Local first, then alphabetical — the same ordering as the account pickers.
  const ordered = [...hosts].sort((a, b) =>
    !a.ssh_target === !b.ssh_target ? a.name.localeCompare(b.name) : a.ssh_target ? 1 : -1
  );

  return (
    // Single column, matching the Projects view's `space-y-4` stack. Two columns
    // halved the width available to the inline shell rows, which carry a session
    // name, a host label and action buttons and so truncate badly.
    <div className="space-y-4">
      {ordered.map((h) => (
        <HostCard
          key={h.id}
          host={h}
          agents={byHost.get(h.id) || []}
          onAddShell={addShell}
          onTest={testHost}
          busy={busy}
          stats={stats[h.id]}
        />
      ))}
    </div>
  );
}
