import React, { useEffect, useRef, useState } from 'react';
import { useApp } from '../context/AppContext';
import VoiceButton from './VoiceButton';

/**
 * ⌘J (Ctrl+J off a Mac): one line to the orchestrator agent from anywhere, e.g. "help
 * this one with its AWS credential" (server/routes/quickask.js). The agent you have
 * open is sent along, so "this one" means it. Also opened by the header's button
 * (window event `maestro:quickask`), which is the way in on a phone. Admin only.
 */
export default function QuickAsk() {
  const { user, agents, activeTerminal } = useApp();
  const isAdmin = user?.role === 'admin';
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [about, setAbout] = useState(null); // agent id the message is about
  const [target, setTarget] = useState(null);
  const [phase, setPhase] = useState('idle'); // idle | sending | sent
  const [err, setErr] = useState('');
  const inputRef = useRef(null);

  useEffect(() => {
    if (!isAdmin) return undefined;
    const onKey = (e) => {
      if (e.key.toLowerCase() !== 'j' || e.altKey || e.shiftKey) return;
      if (!(e.metaKey || e.ctrlKey)) return;
      const el = document.activeElement;
      // Ctrl+J inside a terminal is a newline for the program there; leave it alone.
      if (e.ctrlKey && !e.metaKey && el && el.closest && el.closest('.xterm')) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen((o) => !o);
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey, true); // capture: before xterm or a textarea sees it
    window.addEventListener('maestro:quickask', onOpen);
    return () => { window.removeEventListener('keydown', onKey, true); window.removeEventListener('maestro:quickask', onOpen); };
  }, [isAdmin]);

  useEffect(() => {
    if (!open) return;
    setErr(''); setPhase('idle');
    setAbout(activeTerminal && activeTerminal.agentId ? activeTerminal.agentId : null);
    fetch('/api/quickask/target', { credentials: 'include' }).then((r) => r.json()).then(setTarget).catch(() => setTarget(null));
    setTimeout(() => inputRef.current && inputRef.current.focus(), 0);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (phase !== 'sent') return undefined;
    const t = setTimeout(() => { setOpen(false); setPhase('idle'); }, 1200);
    return () => clearTimeout(t);
  }, [phase]);

  if (!isAdmin || !open) return null;

  const aboutAgent = about && (agents || []).find((a) => a.id === about);
  const isSelf = aboutAgent && target && aboutAgent.id === target.id;

  const send = async () => {
    if (!text.trim() || phase === 'sending') return;
    setPhase('sending'); setErr('');
    try {
      const res = await fetch('/api/quickask', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, aboutAgentId: isSelf ? null : about }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setText('');
      setPhase('sent');
    } catch (e) {
      setErr(e.message);
      setPhase('idle');
    }
  };

  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); }
  };

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/50 flex items-start justify-center pt-[12dvh] px-3"
      onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}
    >
      <div role="dialog" aria-modal="true" aria-label={`Quick ask ${target?.name || 'Maestro'}`} className="w-full max-w-xl rounded-lg bg-gray-900 border border-gray-700 shadow-2xl overflow-hidden">
        <div className="flex items-center gap-2 px-4 pt-3 text-xs text-gray-400">
          <span>To <span className="text-gray-200">{target?.name || '…'}</span></span>
          {aboutAgent && !isSelf && (
            <span className="inline-flex items-center gap-1 rounded bg-gray-800 border border-gray-700 px-1.5 py-0.5">
              about {aboutAgent.name}
              <button type="button" className="text-gray-500 hover:text-gray-200" aria-label="Don't mention this agent" onClick={() => setAbout(null)}>×</button>
            </span>
          )}
          {target && target.status === 'stopped' && <span className="text-amber-400">stopped</span>}
        </div>
        <div className="flex items-start gap-2 px-3 py-2">
          <VoiceButton value={text} onChange={setText} inputRef={inputRef} disabled={phase === 'sending'} />
          <textarea
            ref={inputRef}
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={aboutAgent && !isSelf ? `e.g. help ${aboutAgent.name} get its credential` : 'e.g. find out why em-sim is stuck'}
            className="flex-1 resize-none bg-transparent px-1 py-1 text-base text-gray-100 placeholder-gray-500 focus:outline-none"
          />
        </div>
        <div className="flex items-center gap-3 px-4 py-1.5 border-t border-gray-800 text-[11px] text-gray-500">
          {err ? <span className="text-red-400">{err}</span>
            : phase === 'sent' ? <span className="text-emerald-400">Sent to {target?.name}.</span>
              : <><span>↵ send</span><span>⇧↵ new line</span><span>esc close</span></>}
          <button
            type="button"
            onClick={send}
            disabled={!text.trim() || phase === 'sending'}
            className="ml-auto rounded bg-blue-600 px-2.5 py-1 text-xs text-white disabled:opacity-40"
          >
            {phase === 'sending' ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  );
}
