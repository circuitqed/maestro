import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, useContext, createContext } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import { useApp } from '../context/AppContext';
import { useCompactLayout } from '../hooks/useMediaQuery';
import VoiceButton from './VoiceButton';

// Claude also emits LaTeX with \(...\) and \[...\] delimiters; remark-math only
// understands $...$ / $$...$$. Rewrite those to dollar delimiters, but protect
// fenced/inline code so we never touch real code.
function normalizeMath(text) {
  if (!text) return '';
  const stash = [];
  const guard = (m) => `@@MG${stash.push(m) - 1}@@`;
  let out = text
    .replace(/```[\s\S]*?```/g, guard)
    .replace(/`[^`\n]*`/g, guard);
  out = out
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, e) => `$$${e}$$`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, e) => `$${e}$`);
  // remark-math only renders display (block) math when the $$ delimiters are on
  // their own lines; single-line $$...$$ (and our \[...\] conversion) would
  // otherwise render inline. Put every $$...$$ into block form.
  out = out.replace(/\$\$\s*([\s\S]+?)\s*\$\$/g, (_, e) => `\n\n$$\n${e}\n$$\n\n`);
  return out.replace(/@@MG(\d+)@@/g, (_, i) => stash[Number(i)]);
}

const RECONNECT_DELAYS = [500, 1000, 2000, 5000, 10000]; // Exponential backoff
const CHAT_TAIL_CAP = 500; // matches the server's INITIAL_TAIL_LINES; step size for "load earlier"
// How long an upload may make zero progress before the chip says so. Long enough
// that ordinary TCP jitter on a slow uplink does not trip it.
const UPLOAD_STALL_MS = 20000;
// Uploads go up in slices, because Cloudflare (which fronts the dashboard) kills any
// request whose origin has not answered in ~100s, and the origin cannot answer until
// the last byte arrives. So the cap is not on file size, it is on how much of the
// user's uplink fits in 100 seconds -- which is why a 25MB attachment died mid-bar
// while a 30MB one over the LAN was fine.
//
// 2MB keeps a slice inside the window down to ~20KB/s. Smaller would be safer still
// but each slice is a round trip, and for a remote agent one ssh, so this trades a
// little throughput for a wide margin.
const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
// Per-slice, and reset on each success, so a long upload can survive many blips without
// a budget that runs out halfway.
const UPLOAD_RETRIES = 4;

// ---------------------------------------------------------------------------
// Record classification helpers
// ---------------------------------------------------------------------------

function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  const n = (name || '').toLowerCase();
  if (n === 'bash') return input.command || '';
  if (n === 'edit' || n === 'write' || n === 'multiedit' || n === 'read' || n === 'notebookedit') {
    return input.file_path || input.notebook_path || '';
  }
  if (n === 'agent' || n === 'task') {
    const head = [input.subagent_type ? `→ ${input.subagent_type}` : null, input.description].filter(Boolean).join(': ');
    return head || (typeof input.prompt === 'string' ? input.prompt.slice(0, 140) : '');
  }
  if (n === 'taskcreate') return input.subject || '';
  if (n === 'taskupdate') return `${input.taskId ? `#${input.taskId} ` : ''}${input.status || ''}`.trim();
  if (n === 'webfetch') return input.url || '';
  if (n === 'websearch') return input.query || '';
  try {
    const s = JSON.stringify(input);
    return s.length > 160 ? `${s.slice(0, 160)}…` : s;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

// Provides { agentId, openFile } to file links in rendered markdown: a link to a
// file in the agent's working dir routes to the file endpoint and, for text/markdown,
// opens in the in-app viewer.
const ChatAgentContext = createContext(null);

// Extensions rendered in the in-app viewer (markdown rendered, others as text).
// Images/PDF/binaries are absent — they open via the endpoint (the browser handles them).
const VIEWER_EXTS = new Set([
  'md','markdown','txt','text','rst','log','csv','tsv','json','jsonl','yaml','yml','toml','ini','cfg','conf','env',
  'xml','html','htm','css','scss','less','py','js','jsx','ts','tsx','mjs','cjs','c','cc','cpp','h','hpp','sh','bash',
  'zsh','rb','go','rs','java','kt','swift','php','pl','r','m','sql','lua','dart','scala','vue','svelte','tex','bib',
  'diff','patch','v','sv','vhd','proto','gradle','make','mk','dockerfile','gitignore',
]);

function fileExt(p) {
  const n = String(p).split('/').pop() || '';
  return (n.includes('.') ? n.split('.').pop() : n).toLowerCase();
}

// Extensions/filenames that mark a bare token (in prose or `inline code`) as an
// openable working-dir file. Superset of VIEWER_EXTS plus binaries the viewer still
// downloads (images/pdf/office/archives/media). Curated on purpose: a known ext is
// what keeps `res.setHeader`, `config.provider`, `1.2.3` etc. from becoming links.
const LINKABLE_EXTS = new Set([
  ...VIEWER_EXTS,
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'svg', 'ico', 'pdf',
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods',
  'wav', 'mp3', 'mp4', 'mov', 'webm', 'ogg',
  'lock', 'map', 'wasm', 'bin', 'db', 'sqlite',
]);
const LINKABLE_NAMES = new Set([
  'Makefile', 'Dockerfile', 'LICENSE', 'Procfile', 'Rakefile', 'Gemfile', 'Justfile',
]);

// Split a "path[:line[:col]]" reference into { path, suffix }. The endpoint wants the
// clean path; the suffix is kept only for display so the reference still reads right.
function splitPathRef(token) {
  const m = /^(.*?)(:\d+(?::\d+)?)?$/.exec(String(token));
  return { path: m[1] || '', suffix: m[2] || '' };
}

// Whether a token is a working-dir file path worth linking. Conservative: rejects
// URLs, protocol-relative links, npm scopes, `~`/home paths (outside the confinement
// root), and anything lacking a known file extension or filename.
function isFilePathToken(token) {
  const t = String(token || '').trim();
  if (!t || /\s/.test(t)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^(mailto|tel|data|vbscript|javascript):/i.test(t)) return false;
  if (t.startsWith('//') || /^www\./i.test(t)) return false;
  if (t.startsWith('~') || t.startsWith('@')) return false; // home dir / npm scope
  if (/[()<>*?"'`|=\\]/.test(t)) return false;
  const { path: p } = splitPathRef(t);
  if (!p || p.endsWith('/')) return false; // directory, not a file
  const base = p.split('/').pop();
  if (!base || base === '.' || base === '..') return false;
  if (LINKABLE_NAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return false; // no extension
  return LINKABLE_EXTS.has(base.slice(dot + 1).toLowerCase()); // dot===0 handles .env/.gitignore
}

// Split a plain-text string into text + link mdast nodes, wrapping bare file paths.
// Paths in `backticks` are handled by the inline-code component, not here. Returns
// null when nothing was linkified.
function linkifyText(value) {
  const RE = /(?:\.{0,2}\/)?[A-Za-z0-9_.+-]+(?:\/[A-Za-z0-9_.+-]+)*(?::\d+(?::\d+)?)?/g;
  const out = [];
  let last = 0;
  let m;
  while ((m = RE.exec(value))) {
    const full = m[0];
    const start = m.index;
    const { path: core, suffix } = splitPathRef(full);
    const cleanCore = core.replace(/\.+$/, ''); // drop a trailing sentence period
    if (!isFilePathToken(cleanCore)) continue;
    const consumed = cleanCore.length + suffix.length;
    if (start > last) out.push({ type: 'text', value: value.slice(last, start) });
    const ref = cleanCore + suffix;
    out.push({ type: 'link', url: ref, children: [{ type: 'text', value: ref }] });
    last = start + consumed;
    RE.lastIndex = last; // resume after the consumed part (a trimmed trailing dot stays text)
  }
  if (!out.length) return null;
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
  return out;
}

// remark plugin: turn bare file-path tokens in plain text into links, so they route
// through MarkdownLink -> FileLink. Skips text already inside a link or code.
function remarkFilePaths() {
  const walk = (node) => {
    if (!node || !Array.isArray(node.children)) return;
    if (node.type === 'link' || node.type === 'linkReference') return; // no nested links
    const kids = node.children;
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (c.type === 'text') {
        const repl = linkifyText(c.value);
        if (repl) { kids.splice(i, 1, ...repl); i += repl.length - 1; }
      } else if (c.type !== 'inlineCode' && c.type !== 'code') {
        walk(c);
      }
    }
  };
  return (tree) => walk(tree);
}

const isHtmlPath = (p) => /\.html?$/i.test(String(p || ''));
const viewUrl = (agentId, p) => `/api/agents/${encodeURIComponent(agentId)}/view?path=${encodeURIComponent(p)}`;

// A link to a file in the agent's working dir. Left-click a text/markdown file opens
// the in-app viewer; ctrl/cmd-click (or a non-viewable type) uses the raw endpoint.
function FileLink({ path, className, title, children }) {
  const ctx = useContext(ChatAgentContext);
  const agentId = ctx && ctx.agentId;
  const openFile = ctx && ctx.openFile;
  if (!agentId) return <span className={className}>{children}</span>;
  // An HTML file opens as a page (sandboxed, see /api/view on the server), in a new
  // tab: showing its source in the viewer is rarely what a click on a report means.
  if (isHtmlPath(path)) {
    return (
      <a href={viewUrl(agentId, path)} target="_blank" rel="noopener noreferrer" title={title || `Open ${path} as a page`} className={className}>
        {children}
      </a>
    );
  }
  const url = `/api/agents/${encodeURIComponent(agentId)}/file?path=${encodeURIComponent(path)}`;
  const onClick = (e) => {
    if (!openFile) return; // fall back to opening the raw endpoint
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1) return; // new-tab intent
    e.preventDefault();
    openFile(path); // the viewer handles preview (md/text/image/pdf) + a download button
  };
  return (
    <a href={url} onClick={onClick} target="_blank" rel="noopener noreferrer" title={title || `Open ${path}`} className={className}>
      {children}
    </a>
  );
}

// A markdown link. External URLs (http(s)/mailto/…) and #anchors are left alone;
// anything else is a path in the agent's working dir (trailing :line and #fragment
// stripped), rendered via FileLink.
function MarkdownLink({ node, href, children, ...props }) {
  const cls = 'text-blue-400 underline hover:text-blue-300';
  const raw = typeof href === 'string' ? href : '';
  const external = /^\/\//.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(mailto|tel|data|app|javascript):/i.test(raw);
  const anchor = raw.startsWith('#');
  if (raw && !external && !anchor) {
    const clean = raw.replace(/#.*$/, '').replace(/:\d+(:\d+)?$/, '');
    if (clean) return <FileLink path={clean} className={cls}>{children}</FileLink>;
  }
  return (
    <a href={raw || undefined} {...props} target="_blank" rel="noopener noreferrer" className={cls}>
      {children}
    </a>
  );
}

// A markdown image ![alt](src). An external URL (http/data/blob) renders directly;
// a working-dir path is routed through the agent's file endpoint (otherwise the
// browser resolves it against the maestro origin and shows a broken-image icon).
// Click opens it in the file viewer.
function MarkdownImage({ src, alt }) {
  const ctx = useContext(ChatAgentContext);
  const agentId = ctx && ctx.agentId;
  const openFile = ctx && ctx.openFile;
  const raw = typeof src === 'string' ? src : '';
  const external = /^\/\//.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(data|blob):/i.test(raw);
  if (!raw || external || !agentId) {
    return <img src={raw || undefined} alt={alt || ''} loading="lazy" className="max-w-full rounded my-1" />;
  }
  const clean = raw.replace(/#.*$/, '');
  const url = `/api/agents/${encodeURIComponent(agentId)}/file?path=${encodeURIComponent(clean)}`;
  return (
    <img
      src={url}
      alt={alt || ''}
      title={openFile ? `Open ${clean}` : clean}
      loading="lazy"
      onClick={openFile ? () => openFile(clean) : undefined}
      className={`max-w-full rounded my-1 ${openFile ? 'cursor-zoom-in' : ''}`}
    />
  );
}

const markdownComponents = {
  a: MarkdownLink,
  img: MarkdownImage,
  p: ({ node, ...props }) => <p className="my-1 leading-relaxed" {...props} />,
  ul: ({ node, ...props }) => <ul className="list-disc pl-5 my-1 space-y-0.5" {...props} />,
  ol: ({ node, ...props }) => <ol className="list-decimal pl-5 my-1 space-y-0.5" {...props} />,
  li: ({ node, ...props }) => <li className="leading-relaxed" {...props} />,
  h1: ({ node, ...props }) => <h1 className="text-lg font-bold mt-2 mb-1" {...props} />,
  h2: ({ node, ...props }) => <h2 className="text-base font-bold mt-2 mb-1" {...props} />,
  h3: ({ node, ...props }) => <h3 className="text-sm font-bold mt-2 mb-1" {...props} />,
  h4: ({ node, ...props }) => <h4 className="text-sm font-semibold mt-2 mb-1" {...props} />,
  blockquote: ({ node, ...props }) => (
    <blockquote className="border-l-2 border-gray-600 pl-3 my-1 text-gray-400" {...props} />
  ),
  hr: ({ node, ...props }) => <hr className="my-3 border-gray-700" {...props} />,
  pre: ({ node, ...props }) => (
    <pre
      className="my-2 p-3 rounded bg-gray-950/70 border border-gray-700 overflow-x-auto text-xs leading-relaxed"
      {...props}
    />
  ),
  code({ node, className, children, ...props }) {
    const isBlock = /language-/.test(className || '');
    if (isBlock) {
      return (
        <code className={`${className} font-mono`} {...props}>
          {children}
        </code>
      );
    }
    // An inline-code token that is a working-dir file path (`providers.js`,
    // `server/routes/agents.js:42`) becomes a clickable link into the file viewer,
    // keeping the code-chip look but blue + dotted-underlined to signal it opens.
    const raw = Array.isArray(children) ? children.join('') : String(children ?? '');
    if (isFilePathToken(raw)) {
      const { path: clean } = splitPathRef(raw.trim());
      return (
        <FileLink
          path={clean}
          title={`Open ${raw.trim()}`}
          className="px-1 py-0.5 rounded bg-gray-700/70 text-[0.85em] font-mono text-blue-300 hover:text-blue-200 underline decoration-dotted underline-offset-2 cursor-pointer"
        >
          {children}
        </FileLink>
      );
    }
    return (
      <code
        className="px-1 py-0.5 rounded bg-gray-700/70 text-[0.85em] font-mono text-pink-300"
        {...props}
      >
        {children}
      </code>
    );
  },
  table: ({ node, ...props }) => (
    <div className="overflow-x-auto my-2">
      <table className="border-collapse text-xs" {...props} />
    </div>
  ),
  th: ({ node, ...props }) => (
    <th className="border border-gray-600 px-2 py-1 bg-gray-800 text-left" {...props} />
  ),
  td: ({ node, ...props }) => <td className="border border-gray-700 px-2 py-1" {...props} />,
};

// react-markdown's default urlTransform BLANKS any href whose first colon isn't
// preceded by "/" and isn't a safe protocol — which kills `README.md:10`-style
// file:line links before MarkdownLink can route them. Keep those (and other paths)
// intact while still stripping the dangerous inline-script protocols the default
// sanitizer protected against.
function chatUrlTransform(url) {
  const u = String(url || '');
  if (/^\s*(javascript|vbscript):/i.test(u)) return '';
  if (/^\s*data:/i.test(u) && !/^\s*data:image\//i.test(u)) return '';
  return u;
}

function Markdown({ children }) {
  return (
    <div className="text-sm text-gray-100 break-words min-w-0 max-w-full overflow-hidden">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath, remarkFilePaths]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, errorColor: '#f87171' }]]}
        components={markdownComponents}
        urlTransform={chatUrlTransform}
      >
        {normalizeMath(children)}
      </ReactMarkdown>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Block components
// ---------------------------------------------------------------------------


/**
 * A progress update: thinking the model addressed to the reader.
 *
 * Shown in the message column, not folded into the thinking drawer, but styled
 * apart from a finished answer -- it is a status note mid-turn, and a long turn
 * can emit several. The marker mirrors the bullet the terminal uses for the same
 * records, so the two views read the same way.
 */
function ProgressUpdate({ text }) {
  return (
    <div className="flex gap-2 my-1">
      <span className="flex-shrink-0 mt-[7px] w-1.5 h-1.5 rounded-full bg-sky-400/80" />
      <div className="min-w-0 flex-1 text-gray-300 border-l-2 border-sky-500/30 pl-2.5">
        <Markdown>{text}</Markdown>
      </div>
    </div>
  );
}

/**
 * A context compaction, as a marker rather than a message.
 *
 * When a session runs out of context, Claude writes the summary back in as a
 * `user` turn carrying `isCompactSummary` -- so it rendered in the blue "you"
 * bubble, as if Dave had pasted thousands of words of recap. After a long idle
 * these are the first thing in the scrollback and they bury the actual
 * conversation.
 *
 * Collapsed by default because the summary is machinery, expandable because it is
 * occasionally exactly what you want: it is the only record of what the previous
 * context contained.
 */
function CompactionNotice({ text }) {
  const [open, setOpen] = useState(false);
  const words = String(text || '').trim().split(/\s+/).length;
  return (
    <div className="my-1.5">
      <div className="flex justify-center">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 text-[11px] text-gray-500 hover:text-gray-300 border border-gray-700 bg-gray-800/60 rounded-full px-3 py-0.5"
          title="Claude compacted the conversation and fed itself this summary — not sent by you"
        >
          <svg className={`w-3 h-3 flex-shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          <span>Context compacted — summary carried over ({words.toLocaleString()} words)</span>
        </button>
      </div>
      {open && (
        <div className="mt-1.5 mx-auto max-w-full md:max-w-[92%] rounded-lg border border-gray-700 bg-gray-800/40 px-3 py-2 text-xs text-gray-300">
          <Markdown>{text}</Markdown>
        </div>
      )}
    </div>
  );
}

function ThinkingBlock({ text }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="my-1 rounded border border-gray-700/60 bg-gray-800/40">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center gap-1.5 px-2 py-1 text-xs text-gray-400 hover:text-gray-200 transition-colors"
      >
        <svg
          className={`w-3 h-3 flex-shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
        </svg>
        <span className="italic">Thinking</span>
      </button>
      {open && (
        <div className="px-3 pb-2 text-xs text-gray-400 whitespace-pre-wrap break-words">
          {text}
        </div>
      )}
    </div>
  );
}

// Claude wraps tool errors in <tool_use_error>…</tool_use_error>; strip it for display.
function stripToolError(t) {
  return typeof t === 'string' ? t.replace(/<\/?tool_use_error>/g, '').trim() : t;
}

// Flatten diff input to lines: Claude structuredPatch hunks [{lines:[...]}] or a
// Codex unified_diff string. Lines keep their +/-/space/@@ prefixes.
function toDiffLines(input) {
  if (Array.isArray(input)) {
    const out = [];
    input.forEach((h, i) => {
      if (i > 0) out.push('@@');
      (h.lines || []).forEach((l) => out.push(l));
    });
    return out;
  }
  return typeof input === 'string' ? input.split('\n') : [];
}

function DiffView({ hunks, text }) {
  const lines = toDiffLines(hunks != null ? hunks : text);
  const big = lines.length > 40;
  const [open, setOpen] = useState(!big);
  if (!lines.length) return null;
  const plus = lines.filter((l) => /^\+/.test(l) && !/^\+\+\+/.test(l)).length;
  const minus = lines.filter((l) => /^-/.test(l) && !/^---/.test(l)).length;
  const body = open ? lines : lines.slice(0, 12);
  return (
    <div className="rounded border border-gray-700 bg-gray-950/70 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center gap-2 px-2 py-1 text-[11px] border-b border-gray-700/60 hover:bg-gray-800/40"
      >
        <span className="text-green-400">+{plus}</span>
        <span className="text-red-400">−{minus}</span>
        {big && <span className="ml-auto text-gray-500">{open ? 'collapse' : `show all ${lines.length} lines`}</span>}
      </button>
      <div className="max-h-96 overflow-auto">
        {body.map((l, i) => {
          const cls = /^\+\+\+|^---|^@@/.test(l)
            ? 'text-gray-500'
            : l.startsWith('+') ? 'bg-green-900/25 text-green-300'
            : l.startsWith('-') ? 'bg-red-900/25 text-red-300'
            : 'text-gray-400';
          return (
            <div key={i} className={`px-2 text-[11px] font-mono whitespace-pre-wrap break-all leading-snug ${cls}`}>
              {l || ' '}
            </div>
          );
        })}
        {!open && big && <div className="px-2 py-0.5 text-[10px] text-gray-500">… {lines.length - 12} more lines</div>}
      </div>
    </div>
  );
}

// A block of tool output, collapsed to a preview when large.
function CollapsibleText({ text, isError }) {
  const lines = String(text).split('\n');
  // Big by LINES or by CHARACTERS. A single 2000-char line is big while having
  // one line in it, which drove the hidden-line arithmetic negative -- the chat
  // showed "show -11 more lines". Agents produce exactly that shape: one long
  // JSON blob with escaped newlines inside it.
  const big = lines.length > 16 || text.length > 2000;
  const hiddenLines = Math.max(0, lines.length - 12);
  const [open, setOpen] = useState(!big);
  return (
    <div>
      <pre className={`text-xs font-mono whitespace-pre-wrap break-words ${isError ? 'text-red-300' : 'text-gray-300'}`}>
        {open ? text : lines.slice(0, 12).join('\n')}
      </pre>
      {big && (
        <button type="button" onClick={() => setOpen((o) => !o)} className="mt-1 text-[11px] text-gray-500 hover:text-gray-300">
          {open ? 'show less' : hiddenLines ? `show ${hiddenLines} more lines` : 'show full output'}
        </button>
      )}
    </div>
  );
}

// A todo/plan checklist (Codex update_plan; reusable for Claude TodoWrite).
function ChecklistCard({ title, items }) {
  const mark = { completed: '✓', in_progress: '◐', pending: '○', cancelled: '✕' };
  const col = { completed: 'text-green-400', in_progress: 'text-blue-300', pending: 'text-gray-500', cancelled: 'text-red-400' };
  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded border border-gray-700 bg-gray-800/60 px-2.5 py-1.5">
        <div className="text-xs font-medium text-blue-300 mb-1">{title}</div>
        <div className="space-y-0.5">
          {items.map((it, i) => (
            <div key={i} className="text-xs flex items-start gap-1.5">
              <span className={col[it.status] || 'text-gray-500'}>{mark[it.status] || '○'}</span>
              <span className={it.status === 'completed' ? 'text-gray-500 line-through' : 'text-gray-200'}>{it.label}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ToolUseCard({ block }) {
  const summary = summarizeToolInput(block.name, block.input);
  return (
    <div className="my-1 rounded border border-gray-700 bg-gray-800/60 px-2.5 py-1.5">
      <div className="flex items-center gap-1.5 text-xs">
        <svg className="w-3.5 h-3.5 text-blue-300 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z" />
        </svg>
        <span className="font-medium text-blue-300">{block.name || 'tool'}</span>
      </div>
      {summary && (
        summary.includes('\n') ? (
          <pre className="mt-0.5 text-xs text-gray-400 font-mono whitespace-pre-wrap break-words max-h-32 overflow-auto">{summary}</pre>
        ) : (
          <div className="mt-0.5 text-xs text-gray-400 font-mono truncate" title={summary}>{summary}</div>
        )
      )}
    </div>
  );
}

function ToolResultCard({ result, onImage, isError, diff }) {
  const content = result.content;
  const texts = [];
  const images = [];
  if (typeof content === 'string') {
    if (content) texts.push(stripToolError(content));
  } else if (Array.isArray(content)) {
    content.forEach((b) => {
      if (!b) return;
      // Claude uses {type:'text'} / {type:'image',source:{base64}}; Codex tool output
      // uses {type:'input_text'} / {type:'input_image',image_url:'data:...'}.
      if (b.type === 'text' || b.type === 'input_text') texts.push(stripToolError(b.text));
      else if (b.type === 'image' && b.source?.type === 'base64') {
        images.push(`data:${b.source.media_type};base64,${b.source.data}`);
      } else if (b.type === 'input_image' && typeof b.image_url === 'string' && b.image_url.startsWith('data:')) {
        images.push(b.image_url);
      }
    });
  }
  // When there's a diff (Edit/Write), the text is a boilerplate "file updated" blurb
  // — show the diff instead. Otherwise show the (collapsible) text output.
  const showTexts = diff ? [] : texts.filter((t) => t && t.trim());
  if (showTexts.length === 0 && images.length === 0 && !diff) return null;
  return (
    <div className={`rounded border ${isError ? 'border-red-700/70' : 'border-gray-700'} bg-gray-900/60`}>
      <div className={`px-2 py-0.5 text-[10px] uppercase tracking-wide border-b ${isError ? 'text-red-400 border-red-700/50' : 'text-gray-500 border-gray-700/60'}`}>
        {isError ? 'error' : 'result'}
      </div>
      {diff && <div className="p-2"><DiffView hunks={diff} /></div>}
      {showTexts.length > 0 && (
        <div className="p-2 space-y-1">
          {showTexts.map((t, i) => (
            <CollapsibleText key={i} text={t} isError={isError} />
          ))}
        </div>
      )}
      {/* Images: render at full container width (the original data, not downscaled
          by us) and let the user open the full-resolution image in a new tab. */}
      {images.map((src, i) => (
        <button
          key={i}
          type="button"
          onClick={() => onImage && onImage(src)}
          title="Click to view full size"
          className="block w-full p-2 text-left"
        >
          <img src={src} alt="tool result" className="max-w-full rounded cursor-zoom-in" />
        </button>
      ))}
    </div>
  );
}

// The AskUserQuestion tool_result reads: ... "Question"="Answer" ... — collect the
// chosen answer strings so we can highlight them once the question is answered.
function parseAnswers(text) {
  const set = new Set();
  if (typeof text === 'string') {
    const re = /"[^"]*"\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(text))) set.add(m[1]);
  }
  return set;
}

function QuestionCard({ block, answered, chosen, onAnswer }) {
  const questions = block.input?.questions || [];
  if (questions.length === 0) return null;
  return (
    <div
      className={`my-1 rounded-lg border px-3 py-2 ${
        answered ? 'border-gray-700 bg-gray-800/50' : 'border-blue-500/60 bg-blue-950/30'
      }`}
    >
      {!answered && (
        <div className="flex items-center gap-1.5 text-xs text-blue-300 mb-2">
          <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span className="font-medium">Waiting for your answer</span>
        </div>
      )}
      {questions.map((q, qi) => {
        const clickable = !answered && !q.multiSelect && !!onAnswer;
        return (
          <div key={qi} className={qi > 0 ? 'mt-3' : ''}>
            {q.header && (
              <div className="text-[10px] uppercase tracking-wide text-gray-400 mb-0.5">{q.header}</div>
            )}
            <div className="text-sm text-gray-100 font-medium mb-1.5 break-words">{q.question}</div>
            <div className="space-y-1">
              {(q.options || []).map((opt, oi) => {
                const isChosen = chosen && chosen.has(opt.label);
                return (
                  <button
                    key={oi}
                    type="button"
                    disabled={!clickable}
                    onClick={clickable ? () => onAnswer(oi + 1) : undefined}
                    className={`w-full text-left rounded border px-2.5 py-1.5 transition-colors ${
                      isChosen
                        ? 'border-blue-400 bg-blue-900/40'
                        : clickable
                          ? 'border-gray-600 hover:border-blue-400 hover:bg-blue-900/20 cursor-pointer'
                          : 'border-gray-700 cursor-default'
                    }`}
                  >
                    <div className={`text-sm font-medium ${isChosen ? 'text-blue-200' : 'text-gray-100'}`}>
                      <span className="text-gray-500">{oi + 1}.</span> {opt.label}
                      {isChosen && <span className="ml-1.5 text-xs text-blue-300">✓ chosen</span>}
                    </div>
                    {opt.description && (
                      <div className="text-xs text-gray-400 mt-0.5 break-words">{opt.description}</div>
                    )}
                  </button>
                );
              })}
            </div>
            {!answered && q.multiSelect && (
              <div className="mt-1 text-[11px] text-amber-400/80">
                Multiple-choice — answer in the terminal.
              </div>
            )}
          </div>
        );
      })}
      {!answered && (
        <div className="mt-2 text-[11px] text-gray-500">Click an option, or type a reply below.</div>
      )}
    </div>
  );
}

// A Claude Code select widget (AskUserQuestion, plan approval, etc.) lives only in
// the live pane while active — it isn't written to the transcript until answered.
// Detect it from a pane snapshot and pull the numbered options for clickable answers.
// The composer box: a full-width rule (possibly titled, e.g. "─── History 84/84 ───"),
// a first line starting with ❯/›, continuation lines, then the closing rule. Returns
// [firstLine, lastLine] of its contents, or null.
function composerRange(lines) {
  const RULE = /^\s*─{3,}.*─{3,}\s*$|^\s*─{10,}\s*$/;
  for (let i = lines.length - 1; i > 0; i--) {
    if (!RULE.test(lines[i])) continue;
    let j = i - 1;
    while (j >= 0 && !RULE.test(lines[j])) j--;
    // Only the bottom-most box: rules in scrollback (tool output) are not a composer.
    return j >= 0 && j < i - 1 && /^\s*[❯›>]/.test(lines[j + 1]) ? [j + 1, i - 1] : null;
  }
  return null;
}

export function parseActivePrompt(text) {
  if (!text) return null;
  const lines = text.split('\n');
  // Footer of a live select widget. Claude: "↑/↓ to select" etc.; Codex: "Press
  // enter to continue" under a › cursor. Either way the numbered options sit above
  // it and a number key selects+submits (POST /answer works for both providers).
  // A multi-question AskUserQuestion is a tabbed form: "←  ☒ Color  ☐ Toppings  ✔ Submit  →".
  const TAB_BAR = /^\s*←\s+(.*\S)\s+→\s*$/;
  const tabIdx = lines.findIndex((l) => TAB_BAR.test(l) && /Submit/.test(l));
  // The footer must LOOK like a key-hint line, not merely contain the words: a message
  // in the composer that wrapped as "…we should be able to select" matched the bare
  // /to select/ and turned the rest of the message into fake options (qubit-measurement,
  // 2026-11-24). Real ones start with a key ("Enter to select · ↑/↓ to navigate · Esc
  // to cancel", Codex's "Press enter to continue") or are "·"-separated hints. Lines in
  // the composer box (between the rules, starting at its ❯) are typed text, never a widget.
  const composer = composerRange(lines);
  const HINT = /to select|to navigate|Esc to cancel|↑\/↓|press enter to /i;
  const KEYISH = /^(?:enter|esc|press enter|↑|↓|←|→|tab|space|ctrl|shift)\b|^[↑↓←→]|\s·\s/i;
  let footerIdx = lines.findIndex((l, i) =>
    !(composer && i >= composer[0] && i <= composer[1]) && HINT.test(l) && KEYISH.test(l.trim()));
  // The form's last tab ("Review your answers … ❯ 1. Submit answers  2. Cancel") has
  // NO footer line, so keying on the footer alone hid the one screen that submits.
  if (footerIdx === -1 && tabIdx !== -1) {
    footerIdx = lines.length;
    while (footerIdx > tabIdx + 1 && !lines[footerIdx - 1].trim()) footerIdx--;
  }
  if (footerIdx === -1) return null;
  const options = [];
  let firstOptIdx = -1;
  const start = Math.max(0, footerIdx - 25);
  // Where the ❯ cursor sits: on a numbered row (its index), or on a multi-select's
  // unnumbered "Submit" row (submitCursor). Arrow-driven answers need it.
  let numberedCursor = -1;
  let submitCursor = false;
  let labelCol = -1; // text column of the last numbered option's label
  for (let i = start; i < footerIdx; i++) {
    if (/^\s*[❯›]\s+Submit\s*$/.test(lines[i])) submitCursor = true;
    const m = lines[i].match(/^[\s│┃▎☐☑◉○❯›>*·-]*?(\d+)[.)]\s+(.*\S)\s*$/);
    if (m) {
      if (firstOptIdx === -1) firstOptIdx = i;
      if (/^[\s│┃▎]*[❯›]/.test(lines[i])) numberedCursor = options.length;
      // A ✔ marks the value already in effect (the /model picker uses it). Pull it
      // out of the label so the UI can show "current" as state rather than leaving
      // a stray tick buried in the middle of the text.
      const raw = m[2].trim();
      // A checkbox's tick ("[✔] Cheese") is its state, not "current"; keep it for
      // the checkbox pass below.
      const box = /^\[[ ✔✓xX]\]/.exec(raw);
      const rest = box ? raw.slice(box[0].length) : raw;
      const current = /[✔✓]/.test(rest);
      options.push({ n: parseInt(m[1], 10), label: (box ? box[0] + ' ' : '') + rest.replace(/[✔✓]/g, '').replace(/\s{2,}/g, '  ').trim(), current });
      labelCol = lines[i].indexOf(m[2]);
    } else if (options.length && labelCol > 0 && lines[i].trim()) {
      // AskUserQuestion puts each option's description on the line(s) under it,
      // indented to the label's column. They were dropped, so on a phone (where the
      // terminal is not one tap away) the choice had to be made from bare labels.
      // Rows at the cursor's column ("Submit", "Type something") and rules stay out.
      const t = lines[i].replace(/[│┃▎]/g, ' ');
      const col = t.search(/\S/);
      if (col >= labelCol - 1 && !/^[\s─━═╌]+$/.test(t)) {
        const last = options[options.length - 1];
        last.description = `${last.description ? `${last.description} ` : ''}${t.trim()}`;
      }
    } else if (!lines[i].trim()) {
      labelCol = -1;
    }
  }
  // Not every select is numbered. Claude's "Do you trust this folder?" is driven purely
  // by the ❯ cursor and arrow keys, which left it unanswerable from chat — and on a
  // phone there are no arrow keys at all, so the only way through was a desktop
  // terminal. Collect those rows too: the cursor line plus its siblings, identified by
  // sharing the text column the cursor line starts at.
  let cursorIndex = -1;
  if (options.length === 0) {
    // Anchor on the ❯ row FIRST, then expand in both directions: walking upward alone
    // meets the rows BELOW the cursor before the cursor itself, with no column to
    // match them against, and drops them — which left "Yes, I trust this folder"
    // invisible while "No, exit" showed.
    let cursorAt = -1;
    let textCol = -1;
    for (let i = footerIdx - 1; i >= start; i--) {
      const cm = /^([\s│┃▎]*)([❯›])\s*(.*\S)\s*$/.exec(lines[i]);
      if (cm) { cursorAt = i; textCol = cm[1].length + 2; break; }
      if (!lines[i].trim()) break; // past the widget
    }
    if (cursorAt !== -1) {
      const sibling = (i) => {
        const line = lines[i];
        if (!line || !line.trim()) return null;
        const indent = line.search(/\S/);
        return Math.abs(indent - textCol) <= 1 ? line.trim() : null;
      };
      const rows = [{ label: /^[\s│┃▎]*[❯›]\s*(.*\S)\s*$/.exec(lines[cursorAt])[1].trim(), cursor: true }];
      for (let i = cursorAt - 1; i >= start; i--) {
        const lbl = sibling(i);
        if (!lbl) break;
        rows.unshift({ label: lbl, cursor: false });
      }
      for (let i = cursorAt + 1; i < footerIdx; i++) {
        const lbl = sibling(i);
        if (!lbl) break;
        rows.push({ label: lbl, cursor: false });
      }
      const usable =
        rows.length >= 2 && rows.length <= 8 &&
        rows.every((r) => r.label.length <= 120);
      if (usable) {
        rows.forEach((r, i) => {
          if (r.cursor) cursorIndex = i;
          options.push({ n: null, label: r.label, current: false });
        });
        firstOptIdx = cursorAt - rows.filter((r, i) => i < cursorIndex).length;
      }
    }
  }
  if (options.length === 0) return null;

  // What each AskUserQuestion row really is. A multi-select row is "[ ] Cheese" /
  // "[✔] Cheese" and its number TOGGLES (nothing advances); "Type something" is a
  // text field (press its number, type, Enter), not an answer; "Chat about this"
  // abandons the form.
  for (const o of options) {
    const cb = /^\[([ ✔✓xX])\]\s*(.*)$/.exec(o.label);
    if (cb) { o.checkbox = true; o.checked = cb[1] !== ' '; o.label = cb[2].trim(); }
    if (/^Type something\.?$/i.test(o.label)) o.kind = 'text';
    else if (/^Chat about this$/i.test(o.label)) o.kind = 'chat';
  }
  const multi = options.some((o) => o.checkbox);
  // Row positions for arrow navigation in a multi-select: the checkboxes, then Submit.
  const boxes = options.filter((o) => o.checkbox).length;
  const cursorPos = submitCursor ? boxes : numberedCursor;

  let tabs = null;
  if (tabIdx !== -1 && tabIdx < firstOptIdx) {
    tabs = TAB_BAR.exec(lines[tabIdx])[1].split(/\s{2,}/).map((t) => {
      const m = /^([☐☒✔])\s*(.*)$/.exec(t.trim());
      return m ? { label: m[2], done: m[1] !== '☐', submit: m[1] === '✔' } : { label: t.trim(), done: false };
    });
  }

  // The review tab: the answers so far, then "Ready to submit your answers?".
  const reviewAt = lines.findIndex((l, i) => i > tabIdx && i < firstOptIdx && /^\s*Review your answers\s*$/.test(l));
  if (tabIdx !== -1 && reviewAt !== -1) {
    const review = [];
    for (let i = reviewAt + 1; i < firstOptIdx; i++) {
      const q = /^\s*●\s*(.*\S)/.exec(lines[i]);
      const a = /^\s*→\s*(.*\S)/.exec(lines[i]);
      if (q) review.push({ q: q[1], a: '' });
      else if (a && review.length) review[review.length - 1].a = a[1];
    }
    const ask = lines.slice(reviewAt + 1, firstOptIdx).map((l) => l.trim()).filter((l) => /\?$/.test(l)).pop();
    const warning = lines.slice(reviewAt + 1, firstOptIdx).map((l) => l.trim()).find((l) => /^⚠/.test(l));
    return { question: ask || 'Ready to submit your answers?', options, cursorIndex, tabs, review, warning: warning ? warning.replace(/^⚠\s*/, '') : null, multi: false };
  }

  const qLines = [];
  for (let i = firstOptIdx - 1; i >= start && qLines.length < 4; i--) {
    if (i === tabIdx) break; // the tab bar is above the question, not part of it
    const t = lines[i].replace(/[│╰╯╭╮─┃▎☐☑◉○❯›>]/g, '').trim();
    if (!t) {
      if (qLines.length) break;
      continue;
    }
    if (/to select|to navigate/.test(t)) break;
    qLines.unshift(t);
  }
  return { question: qLines.join(' ').slice(0, 400), options, cursorIndex, tabs, multi, cursorPos, submitPos: boxes };
}

// Characters that can legitimately appear in a URL — used to decide whether the
// next pane line is a continuation of a wrapped URL rather than the next widget row.
const URL_CHARS = /^[A-Za-z0-9%\-._~:/?#[\]@!$&'()*+,;=]+$/;

/**
 * Detect Claude Code's `/login` widget in the live pane.
 *
 * The pane hard-wraps the OAuth URL at the terminal width with NO continuation
 * marker, e.g.
 *     https://claude.com/cai/oauth/authorize?code=true&client_id=…&response_type=
 *     code&redirect_uri=…&scope=org%3Acreate_api_key+user%
 *     3Aprofile+…&state=…
 * so the link is only usable if the fragments are concatenated back together. The
 * widget's own rows are indented; the URL fragments start at column 0 and contain
 * no spaces, which is what separates them cleanly.
 */
function parseLoginPrompt(text) {
  if (!text) return null;
  const lines = text.split('\n');
  // The flow ends on a modal that only wants Enter. Nothing can be typed while it is
  // up — a message pasted into it goes nowhere — so surface it as a button rather than
  // leaving the agent looking idle but unresponsive.
  const done = lines.some((l) => /press enter to continue/i.test(l));
  if (done) {
    const who = (lines.map((l) => /logged in as\s+(\S+)/i.exec(l)).find(Boolean) || [])[1] || null;
    return { stage: 'done', account: who };
  }
  const widgetOpen = lines.some((l) => /Browser didn.t open|Paste code here/i.test(l));
  if (!widgetOpen) {
    // Not signed in, but the widget is not up: Claude parks on a status line like
    // "Not logged in · Run /login" next to the input box. Offer to START the flow,
    // otherwise the user still has to go to tmux just to type /login — which is the
    // whole thing we are trying to avoid.
    //
    // Two ways to get this wrong, both seen live: the agent's OWN message text
    // ("⏺ Login expired · Please run /login") is not a status line and stays on
    // screen after the fact, so bulleted lines are excluded; and the status only
    // means anything near the input, so only the tail of the visible pane counts.
    // Bulleted lines are the agent's OWN message text ("⏺ Login expired · Please run
    // /login"), which lingers on screen long after the fact — never a live status.
    const tail = lines.slice(-12).filter((l) => !/[⏺●○✻]/.test(l));
    // Test a 3-line window, not single lines: a narrow pane wraps the notice, and
    // razzle's "OAuth token unavailable — run /login to restore Remote Control" was
    // split across three lines at 40 columns, so no single line carried both halves.
    const needs = tail.some((_, i) => {
      const win = tail.slice(i, i + 3).join(' ');
      return (
        /\/login\b/.test(win) &&
        /not logged in|login expired|session expired|oauth token (unavailable|expired|invalid)|authentication (failed|required|expired)|run \/login/i.test(win)
      );
    });
    return needs ? { stage: 'needed' } : null;
  }

  let url = '';
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].replace(/\s+$/, '');
    if (!/^https?:\/\/\S+$/.test(head)) continue;
    url = head;
    for (let j = i + 1; j < lines.length; j++) {
      const cont = lines[j].replace(/\s+$/, '');
      if (!cont || !URL_CHARS.test(cont)) break; // indented or non-URL => end of the link
      url += cont;
    }
    break;
  }
  if (!url) return null;
  return { stage: 'prompt', url, wantsCode: lines.some((l) => /Paste code here/i.test(l)) };
}

// The `/login` flow rendered as a real form: open the page, then paste the code
// back. Doing this in the terminal meant selecting a 400-character soft-wrapped
// URL by hand, which is exactly what the terminal is worst at on a phone.
function LoginPromptCard({ prompt, onSubmitCode, onStartLogin, onPressKeys }) {
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [starting, setStarting] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked (non-https origin); the link and the raw text are still there */
    }
  };

  if (prompt.stage === 'done') {
    return (
      <div className="flex justify-start">
        <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded-lg border border-emerald-500/50 bg-emerald-950/20 px-3 py-2">
          <div className="text-sm text-emerald-200 mb-2">
            Signed in{prompt.account ? ` as ${prompt.account}` : ''}. The agent is holding on a
            confirmation — it can't take a message until this is dismissed.
          </div>
          <button
            type="button"
            onClick={() => onPressKeys && onPressKeys(['Enter'])}
            className="rounded bg-emerald-600/80 hover:bg-emerald-600 text-white text-sm px-3 py-1"
          >
            Continue
          </button>
        </div>
      </div>
    );
  }

  const submit = async (e) => {
    e.preventDefault();
    const v = code.trim();
    if (!v || sending) return;
    setSending(true);
    try {
      await onSubmitCode(v);
      setCode('');
    } finally {
      setSending(false);
    }
  };

  const startLogin = async () => {
    if (starting) return;
    setStarting(true);
    try {
      await onStartLogin();
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded-lg border border-amber-500/60 bg-amber-950/20 px-3 py-2">
        <div className="flex items-center gap-1.5 text-xs text-amber-300 mb-2">
          <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M12 11c0-1.105.895-2 2-2h.5a2.5 2.5 0 000-5H12m0 7v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span className="font-medium">This agent needs you to sign in</span>
        </div>

        {prompt.stage === 'needed' ? (
          <div>
            <p className="text-sm text-gray-200 mb-2">
              The agent is signed out. Start the sign-in and the link will appear here.
            </p>
            <button
              type="button"
              onClick={startLogin}
              disabled={starting}
              className="rounded bg-amber-600/80 hover:bg-amber-600 disabled:opacity-40 px-3 py-1.5 text-sm text-white font-medium"
            >
              {starting ? 'Starting…' : 'Start sign-in'}
            </button>
          </div>
        ) : (
        <>
        <div className="flex flex-wrap gap-2 mb-2">
          <a
            href={prompt.url}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded bg-amber-600/80 hover:bg-amber-600 px-3 py-1.5 text-sm text-white font-medium"
          >
            Open sign-in page
          </a>
          <button
            type="button"
            onClick={copy}
            className="rounded border border-gray-600 hover:border-gray-400 px-3 py-1.5 text-sm text-gray-200"
          >
            {copied ? 'Copied' : 'Copy link'}
          </button>
        </div>

        {prompt.wantsCode && (
          <form onSubmit={submit} className="flex gap-2">
            <input
              type="text"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Paste the code from that page"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="flex-1 min-w-0 px-2 py-1.5 bg-gray-900 border border-gray-600 rounded text-sm text-white font-mono
                         focus:outline-none focus:border-amber-500"
            />
            <button
              type="submit"
              disabled={!code.trim() || sending}
              className="rounded bg-amber-600/80 hover:bg-amber-600 disabled:opacity-40 px-3 py-1.5 text-sm text-white font-medium flex-shrink-0"
            >
              {sending ? '…' : 'Submit'}
            </button>
          </form>
        )}

        {/* The reassembled link, in full, for the case where neither the button nor
            the clipboard is usable (e.g. copying it to another device by hand). */}
        <details className="mt-2">
          <summary className="text-xs text-gray-400 cursor-pointer">Show full URL</summary>
          <div className="mt-1 text-[11px] font-mono text-gray-300 break-all select-all">{prompt.url}</div>
        </details>
        </>
        )}
      </div>
    </div>
  );
}

/**
 * Detect the /effort slider, which is NOT a numbered list and so is invisible to
 * parseActivePrompt:
 *
 *      Effort
 *              Faster                              Smarter
 *              ──────────────▲───────────┆──────────────
 *              low   medium  high   xhigh   max    ultracode
 *      ←/→ to adjust · Enter to confirm · Esc to cancel
 *
 * The levels sit on one line, the current position is a ▲ on the ruler above it,
 * and it is driven with arrow keys — no number can select anything. Returns the
 * level names plus the current index, worked out by which level the ▲ sits nearest
 * horizontally.
 */
function parseEffortPrompt(text) {
  if (!text) return null;
  const lines = text.split('\n');
  const footer = lines.findIndex((l) => /←\/→ to adjust/.test(l));
  if (footer === -1) return null;
  if (!lines.slice(Math.max(0, footer - 8), footer).some((l) => /\bEffort\b/.test(l))) return null;

  // The ruler carries the ▲ marker; the level names are the line just below it.
  let markerCol = -1;
  let levels = null;
  for (let i = Math.max(0, footer - 8); i < footer; i++) {
    const col = lines[i].indexOf('▲');
    if (col !== -1) {
      markerCol = col;
      for (let j = i + 1; j < footer; j++) {
        const words = [...lines[j].matchAll(/\S+/g)];
        // A level row is several bare words; 2+ keeps stray captions out.
        if (words.length >= 2) {
          levels = words.map((m) => ({ name: m[0], col: m.index + m[0].length / 2 }));
          break;
        }
      }
      break;
    }
  }
  if (markerCol === -1 || !levels || levels.length < 2) return null;

  let current = 0;
  let best = Infinity;
  levels.forEach((l, i) => {
    const d = Math.abs(l.col - markerCol);
    if (d < best) { best = d; current = i; }
  });
  return { levels: levels.map((l) => l.name), current };
}

// The /effort slider as buttons. Clicking a level presses ←/→ the right number of
// times and confirms, which is the only way to move a slider from the chat.
function EffortPromptCard({ prompt, onPressKeys }) {
  const [busy, setBusy] = useState(false);
  const choose = async (idx) => {
    if (busy) return;
    const delta = idx - prompt.current;
    if (delta === 0) return;
    setBusy(true);
    try {
      const arrow = delta > 0 ? 'Right' : 'Left';
      await onPressKeys([...Array(Math.abs(delta)).fill(arrow), 'Enter']);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded-lg border border-blue-500/60 bg-blue-950/30 px-3 py-2">
        <div className="text-xs text-blue-300 mb-2 font-medium">Set reasoning effort</div>
        <div className="flex flex-wrap gap-1.5">
          {prompt.levels.map((name, i) => (
            <button
              key={name}
              type="button"
              disabled={busy}
              onClick={() => choose(i)}
              className={`rounded px-2.5 py-1 text-sm border transition-colors disabled:opacity-50 ${
                i === prompt.current
                  ? 'border-blue-400 bg-blue-600/40 text-white'
                  : 'border-gray-600 text-gray-200 hover:border-blue-400 hover:bg-blue-900/20'
              }`}
            >
              {name}
              {i === prompt.current && <span className="ml-1 text-blue-300">✓</span>}
            </button>
          ))}
        </div>
        <div className="mt-2 flex gap-3 text-xs">
          <button type="button" onClick={() => onPressKeys(['Escape'])} className="text-gray-400 hover:text-gray-200">
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Detect a model / reasoning-effort picker in the live pane and pull it apart into
 * something worth rendering. Both CLIs put the choice in a numbered list, so the
 * generic select parser *did* catch it — it just produced a bad card: label and
 * description jammed into one run-on line, wrapped descriptions cut off mid-word,
 * the heading swallowed into a paragraph of pane furniture, and no way to reach the
 * per-option actions the widgets actually offer.
 *
 * Claude Code (v2.1.275):
 *      Select model
 *      Switch between Claude models. Your pick becomes the default for new sessions.
 *        1. Default (recommended)  Opus 5 with 1M context · Best for everyday tasks
 *      ❯ 3. Fable ✔                Fable 5.1 · Most capable for your hardest and
 *                                  longest-running tasks
 *      ● High effort (default) ←/→ to adjust
 *      Enter to set as default · s to use this session only · Esc to cancel
 *
 * Codex (v0.153.4) asks the same thing over two pages — model, then effort:
 *      Select Model and Effort                 Select Reasoning Level for gpt-5.6-terra
 *      1. gpt-5.6-sol (default)  …             1. Low               …
 *      › 4. gpt-6-astra (current)  …           › 2. Medium (default)  …
 *      Press enter to confirm or esc to go back
 *
 * Verified against both live: a digit key selects AND submits, so one click per
 * option works everywhere. The ❯/› marker is the cursor position, which is what
 * makes Claude's "s = this session only" reachable — walk the cursor to the row
 * with Up/Down, then press s.
 */
// Turn a model id into something worth putting in a title bar: "claude-opus-4-8" ->
// "Opus 4.8", "claude-haiku-4-5-20251001" -> "Haiku 4.5", "claude-opus-5[1m]" ->
// "Opus 5 (1M)". OpenAI ids ("gpt-6-astra") are already readable, so leave them be.
function friendlyModel(id) {
  if (!id || typeof id !== 'string' || id === '<synthetic>') return null;
  let s = id.trim();
  if (!/^claude-/.test(s)) return s;
  let suffix = '';
  const ctx = /\[(\d+m)\]$/i.exec(s);
  if (ctx) { suffix = ` (${ctx[1].toUpperCase()})`; s = s.slice(0, ctx.index); }
  s = s.replace(/^claude-/, '').replace(/-\d{8}$/, ''); // drop the release date
  const parts = s.split('-').filter(Boolean);
  if (!parts.length) return id;
  const family = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
  const version = parts.slice(1).join('.');
  return `${family}${version ? ` ${version}` : ''}${suffix}`;
}

/**
 * The model in use, read from the live pane. Both CLIs print it, and for Codex the
 * status line above the composer is the only source that updates the moment you
 * switch — the transcript's turn_context doesn't move until the next turn.
 *
 *   Codex banner:  "model:     gpt-6-astra high   /model to change"
 *   Codex status:  "gpt-5.6-luna low fast · /home/projects/…"
 *   Claude banner: "Fable 5.1 with high effort · Claude Max"
 */
// "⎿  Set model to `Fable 5.1` and saved as your default for new sessions" — Claude
// records the outcome of /model as a local-command line in the transcript.
const MODEL_SET_RE = /Set model to `?([^`\n]+?)`?\s+(?:and saved as your default|for this session)/;

function recordPlainText(rec) {
  const c = rec && rec.message && rec.message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join(' ');
  return '';
}

function parsePaneModel(text, provider) {
  if (!text) return null;
  const lines = text.split('\n');
  if (provider === 'codex') {
    for (let i = lines.length - 1; i >= 0; i--) {
      const st = /^\s*(gpt-[\w.]+(?:-[a-z]+)?)\s+(low|medium|high|xhigh|extra high|max|ultra)\b/i.exec(lines[i]);
      if (st) return { model: st[1], effort: st[2].toLowerCase() };
      const bn = /^[\s│|]*model:\s+(\S+)(?:\s+(\S+))?/i.exec(lines[i]);
      if (bn && !/change/i.test(bn[1])) {
        return { model: bn[1], effort: bn[2] && !/\//.test(bn[2]) ? bn[2].toLowerCase() : null };
      }
    }
    return null;
  }
  // Claude's banner drops the effort clause for models that don't take one
  // ("Haiku 4.5 · Claude Max" vs "Fable 5.1 with high effort · Claude Max"), so
  // anchor on the plan suffix and treat the effort as optional.
  for (let i = 0; i < lines.length; i++) {
    const m = /^\W*\s*([A-Z][A-Za-z]*(?:\s+[\d.]+)?)(?:\s+with\s+(\w+)\s+effort)?\s*·\s*Claude\b/.exec(lines[i]);
    if (m) return { model: m[1], effort: m[2] ? m[2].toLowerCase() : null };
  }
  return null;
}

function parseModelPrompt(text) {
  if (!text) return null;
  const lines = text.split('\n');
  const HEADINGS = [
    { re: /^\s*Select model\s*$/i, kind: 'model', title: 'Select model' },
    { re: /^\s*Select Model and Effort\s*$/i, kind: 'model', title: 'Select model' },
    { re: /^\s*Select Reasoning Level(?:\s+for\s+(.+?))?\s*$/i, kind: 'effort', title: 'Select reasoning effort' },
  ];
  // Last match wins: a closed picker leaves its heading in the scrollback above.
  let head = null;
  for (let i = lines.length - 1; i >= 0 && !head; i--) {
    for (const h of HEADINGS) {
      const m = h.re.exec(lines[i]);
      if (m) { head = { idx: i, kind: h.kind, title: h.title, subject: m[1] || null }; break; }
    }
  }
  if (!head) return null;

  const OPTION = /^([^\dA-Za-z]*)(\d+)[.)]\s+(.*\S)\s*$/;
  const options = [];
  let highlighted = null;
  let effort = null;
  let canSessionOnly = false;
  let indent = 0;
  for (let i = head.idx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/Esc to cancel|esc to go back/i.test(line)) {
      canSessionOnly = /to use this session only/i.test(line);
      break;
    }
    // Claude shows the effort for whichever row the cursor is on — "● High effort
    // (default) ←/→ to adjust", or "○ Effort not supported for Haiku". Keep either.
    const em = /^[\s│┃▎]*[●◉○]\s*(.+?)\s*$/.exec(line);
    if (em) { effort = em[1].replace(/\s*←\/→\s*to adjust\s*$/, '').trim(); continue; }
    const m = OPTION.exec(line);
    if (m) {
      const n = parseInt(m[2], 10);
      if (/[❯›>]/.test(m[1])) highlighted = n;
      indent = line.indexOf(m[2]);
      // Two or more spaces separate the option's name from its blurb; one space is
      // just a space inside either of them.
      const rest = m[3];
      const split = /\s{2,}/.exec(rest);
      let label = (split ? rest.slice(0, split.index) : rest).trim();
      let description = split ? rest.slice(split.index).trim() : '';
      const current = /[✔✓]/.test(label) || /\(current\)$/i.test(label);
      label = label.replace(/[✔✓]/g, '').trim();
      // A trailing "(default)" / "(recommended)" / "(current)" is a state marker, not
      // part of the name — lift it out so it can be a badge instead of punctuation.
      let tag = null;
      const tm = /\s*\((default|recommended|current)\)$/i.exec(label);
      if (tm) { tag = tm[1].toLowerCase(); label = label.slice(0, tm.index).trim(); }
      options.push({ n, label, description, current, tag });
      continue;
    }
    // A wrapped description continues under the blurb column; without this the tail
    // of the longest option ("…longest-running tasks") was simply dropped.
    if (options.length && line.trim() && line.search(/\S/) > indent) {
      const last = options[options.length - 1];
      last.description = `${last.description} ${line.trim()}`.trim();
    }
  }
  if (!options.length) return null;
  return { kind: head.kind, title: head.title, subject: head.subject, options, highlighted, effort, canSessionOnly };
}

// The model/effort picker as a real chooser: each option is a row with its name,
// its blurb, and what it currently is. Clicking picks it (a digit key selects and
// submits in both CLIs). Claude also offers "just this session", which needs the
// cursor moved onto the row first — that's what `highlighted` is for.
function ModelPromptCard({ prompt, onAnswer, onPressKeys, provider }) {
  const [busy, setBusy] = useState(false);
  const sessionOnly = prompt.canSessionOnly && prompt.highlighted != null;
  const cursorLabel = (prompt.options.find((o) => o.n === prompt.highlighted) || {}).label || null;

  const pickSessionOnly = async (n) => {
    if (busy) return;
    setBusy(true);
    try {
      const delta = n - prompt.highlighted;
      const arrow = delta > 0 ? 'Down' : 'Up';
      await onPressKeys([...Array(Math.abs(delta)).fill(arrow), 's']);
    } finally {
      setBusy(false);
    }
  };

  const TAGS = {
    current: 'bg-blue-600/40 text-blue-200',
    default: 'bg-gray-600/50 text-gray-200',
    recommended: 'bg-gray-600/50 text-gray-200',
  };

  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded-lg border border-blue-500/60 bg-blue-950/30 px-3 py-2">
        <div className="flex items-center gap-1.5 text-xs text-blue-300 mb-2">
          <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
          </svg>
          <span className="font-medium">{prompt.title}</span>
          {prompt.subject && <span className="text-gray-400">for {prompt.subject}</span>}
          {prompt.effort && (
            // The effort belongs to the row the cursor is on, not to the picker as a
            // whole — name that row unless the text already does.
            <span className="ml-auto text-[10px] rounded bg-gray-700/70 text-gray-300 px-1.5 py-0.5 truncate max-w-[55%]">
              {cursorLabel && !prompt.effort.includes(cursorLabel) ? `${cursorLabel}: ${prompt.effort}` : prompt.effort}
            </span>
          )}
        </div>
        <div className="space-y-1">
          {prompt.options.map((opt) => (
            <div
              key={opt.n}
              className={`group flex items-start gap-2 rounded border px-2.5 py-1.5 transition-colors ${
                opt.current
                  ? 'border-blue-400/70 bg-blue-900/30'
                  : 'border-gray-600 hover:border-blue-400 hover:bg-blue-900/20'
              }`}
            >
              <button
                type="button"
                disabled={busy}
                onClick={() => onAnswer && onAnswer(opt.n)}
                className="flex-1 min-w-0 text-left disabled:opacity-50"
              >
                <div className="text-sm text-gray-100">
                  <span className="text-gray-500">{opt.n}.</span>{' '}
                  <span className="font-medium">{opt.label}</span>
                  {opt.current && (
                    <span className="ml-1.5 text-[10px] rounded bg-blue-600/40 text-blue-200 px-1.5 py-0.5 align-middle">
                      current
                    </span>
                  )}
                  {opt.tag && !(opt.current && opt.tag === 'current') && (
                    <span className={`ml-1.5 text-[10px] rounded px-1.5 py-0.5 align-middle ${TAGS[opt.tag] || TAGS.default}`}>
                      {opt.tag}
                    </span>
                  )}
                </div>
                {opt.description && (
                  <div className="text-xs text-gray-400 mt-0.5 break-words">{opt.description}</div>
                )}
              </button>
              {sessionOnly && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => pickSessionOnly(opt.n)}
                  title="Use for this session only — leaves your default untouched"
                  className="flex-shrink-0 self-center text-[11px] rounded border border-gray-600 px-1.5 py-0.5 text-gray-400 hover:text-white hover:border-blue-400 disabled:opacity-50"
                >
                  This session
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-3 text-[11px] text-gray-500">
          <button type="button" onClick={() => onPressKeys(['Escape'])} className="text-gray-400 hover:text-gray-200">
            Cancel
          </button>
          <span className="min-w-0">
            {prompt.kind === 'effort'
              ? 'Applies to this session.'
              : sessionOnly
                ? 'Clicking a model also makes it your default for new sessions.'
                : provider === 'codex'
                  ? 'Codex saves this to ~/.codex/config.toml, so it also becomes the default for new sessions.'
                  : 'Applies to this session.'}
          </span>
        </div>
      </div>
    </div>
  );
}

const moveKeys = (from, to) => Array(Math.abs(to - from)).fill(to > from ? 'Down' : 'Up');

function ActivePromptCard({ prompt, onAnswer, onPressKeys, onTypeAnswer }) {
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  const textOpt = prompt.options.find((o) => o.kind === 'text' && o.n);
  const choices = prompt.options.filter((o) => o.kind !== 'text' && o.kind !== 'chat');
  const chatOpt = prompt.options.find((o) => o.kind === 'chat' && o.n);
  // "Type something": its number opens the field, then the text goes in over the
  // same paste path as a chat message (inert, and it ends with Enter).
  const sendTyped = async () => {
    const text = typed.replace(/\s*\n\s*/g, ' ').trim();
    if (!text || !textOpt || !onTypeAnswer || busy) return;
    setBusy(true);
    try {
      if (prompt.multi) {
        // A multi-select's number only ticks the row, and its field takes text only
        // with the cursor on it. Typing ticks the row; Enter toggles it. So walk
        // there, paste (whose Enter unticks), then one more Enter to tick it again.
        if (!onPressKeys || prompt.cursorPos == null || prompt.cursorPos < 0) return;
        const keys = moveKeys(prompt.cursorPos, prompt.options.indexOf(textOpt));
        if (keys.length) await onPressKeys(keys);
      } else {
        await onAnswer(textOpt.n); // focuses the field
      }
      await new Promise((r) => setTimeout(r, 500));
      await onTypeAnswer(text);
      if (prompt.multi) {
        await new Promise((r) => setTimeout(r, 400));
        await onPressKeys(['Enter']);
      }
      setTyped('');
    } finally {
      setBusy(false);
    }
  };
  // Un-numbered widgets have no key that selects directly, so move the cursor the
  // required number of rows and press Enter — the same trick the model picker uses for
  // "this session only".
  const choose = async (opt, idx) => {
    if (opt.n) { onAnswer && onAnswer(opt.n); return; }
    if (busy || !onPressKeys || prompt.cursorIndex == null || prompt.cursorIndex < 0) return;
    setBusy(true);
    try {
      const delta = idx - prompt.cursorIndex;
      const arrow = delta > 0 ? 'Down' : 'Up';
      await onPressKeys([...Array(Math.abs(delta)).fill(arrow), 'Enter']);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded-lg border border-blue-500/60 bg-blue-950/30 px-3 py-2">
        <div className="flex items-center gap-1.5 text-xs text-blue-300 mb-2">
          <svg className="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span className="font-medium">The agent is waiting for your answer</span>
        </div>
        {prompt.tabs && prompt.tabs.length > 1 && (
          // The form's questions, done or not; ← / → move between them.
          <div className="flex flex-wrap items-center gap-1 mb-2">
            {prompt.tabs.map((t, i) => (
              <span
                key={`${t.label}-${i}`}
                className={`text-[11px] rounded px-1.5 py-0.5 border ${
                  t.submit
                    ? 'border-gray-600 text-gray-400'
                    : t.done
                      ? 'border-green-600/50 bg-green-900/20 text-green-300'
                      : 'border-gray-600 text-gray-300'
                }`}
              >
                {t.submit ? '' : t.done ? '✓ ' : ''}{t.label}
              </span>
            ))}
            {onPressKeys && (
              <span className="ml-auto flex gap-1">
                <button type="button" disabled={busy} onClick={() => onPressKeys(['Left'])}
                        className="text-[11px] rounded border border-gray-600 px-1.5 py-0.5 text-gray-300 hover:border-blue-400 disabled:opacity-50"
                        title="Previous question">←</button>
                <button type="button" disabled={busy} onClick={() => onPressKeys(['Right'])}
                        className="text-[11px] rounded border border-gray-600 px-1.5 py-0.5 text-gray-300 hover:border-blue-400 disabled:opacity-50"
                        title="Next question">→</button>
              </span>
            )}
          </div>
        )}
        {prompt.question && (
          <div className="text-sm text-gray-100 mb-1.5 whitespace-pre-wrap break-words">{prompt.question}</div>
        )}
        {prompt.review && prompt.review.length > 0 && (
          <dl className="mb-2 space-y-1 text-sm">
            {prompt.review.map((r, i) => (
              <div key={i}>
                <dt className="text-gray-400 text-xs">{r.q}</dt>
                <dd className="text-gray-100">{r.a || <span className="text-amber-300">not answered</span>}</dd>
              </div>
            ))}
          </dl>
        )}
        {prompt.warning && (
          <div className="mb-2 text-xs text-amber-300">⚠ {prompt.warning}</div>
        )}
        <div className="space-y-1">
          {choices.map((opt) => {
            const idx = prompt.options.indexOf(opt);
            return (
              <button
                key={opt.n ?? `c${idx}`}
                type="button"
                disabled={busy}
                onClick={() => choose(opt, idx)}
                aria-pressed={opt.checkbox ? opt.checked : undefined}
                className={`w-full text-left rounded border px-2.5 py-1.5 text-sm text-gray-100 transition-colors cursor-pointer disabled:opacity-50 ${
                  (idx === prompt.cursorIndex && !opt.n) || opt.checked
                    ? 'border-blue-400/70 bg-blue-900/30'
                    : 'border-gray-600 hover:border-blue-400 hover:bg-blue-900/20'
                }`}
              >
                {opt.checkbox ? (
                  <span className={opt.checked ? 'text-blue-300' : 'text-gray-500'}>{opt.checked ? '☑' : '☐'}</span>
                ) : opt.n ? (
                  <span className="text-gray-500">{opt.n}.</span>
                ) : null}{' '}
                {opt.label}
                {opt.current && (
                  <span className="ml-1.5 text-[10px] rounded bg-blue-600/40 text-blue-200 px-1.5 py-0.5 align-middle">
                    current
                  </span>
                )}
                {opt.description && (
                  <span className="block text-xs text-gray-400 mt-0.5 break-words">{opt.description}</span>
                )}
              </button>
            );
          })}
        </div>
        {textOpt && onTypeAnswer && (
          <form
            className="mt-1.5 flex gap-1.5"
            onSubmit={(e) => { e.preventDefault(); sendTyped(); }}
          >
            <input
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              disabled={busy}
              placeholder="Or type your own answer…"
              aria-label="Type your own answer"
              className="min-w-0 flex-1 rounded border border-gray-600 bg-gray-900/60 px-2.5 py-1.5 text-sm text-gray-100 placeholder-gray-500 focus:border-blue-400 focus:outline-none"
            />
            <button
              type="submit"
              disabled={busy || !typed.trim()}
              className="rounded border border-blue-500/70 bg-blue-700/40 px-3 py-1.5 text-sm text-blue-100 hover:bg-blue-700/60 disabled:opacity-40"
            >
              Answer
            </button>
          </form>
        )}
        {(prompt.multi || chatOpt) && (
          <div className="mt-2 flex items-center gap-2">
            {prompt.multi && onPressKeys && (
              // Numbers only toggle a multi-select. Its own "Submit" row moves on (to
              // the next question, or the review); → would not while the cursor is in
              // the text field, where it moves the text cursor instead.
              <button
                type="button"
                disabled={busy}
                onClick={() => onPressKeys(
                  prompt.cursorPos >= 0 ? [...moveKeys(prompt.cursorPos, prompt.submitPos), 'Enter'] : ['Right']
                )}
                className="rounded border border-blue-500/70 bg-blue-700/40 px-3 py-1 text-sm text-blue-100 hover:bg-blue-700/60 disabled:opacity-50"
              >
                Next →
              </button>
            )}
            {chatOpt && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onAnswer(chatOpt.n)}
                className="ml-auto text-xs text-gray-400 hover:text-gray-200 underline-offset-2 hover:underline disabled:opacity-50"
              >
                {chatOpt.label} instead
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// Derive a short activity label from the transcript so the indicator can say
// what the agent is doing (running a tool it hasn't returned from, else generic).
function deriveActivity(records) {
  const resultIds = new Set();
  for (const r of records) {
    const c = r.message?.content;
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b && b.type === 'tool_result' && b.tool_use_id) resultIds.add(b.tool_use_id);
      }
    }
  }
  let pendingTool = null;
  for (const r of records) {
    const c = r.message?.content;
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b && b.type === 'tool_use' && b.id && !resultIds.has(b.id)) pendingTool = b.name;
      }
    }
  }
  return pendingTool ? `Running ${pendingTool}…` : 'Working…';
}

function WorkingIndicator({ label }) {
  return (
    <div className="flex justify-start">
      <div className="flex items-center gap-2 rounded-lg border border-gray-700 bg-gray-800/70 px-3 py-2">
        <span className="flex gap-1" aria-hidden="true">
          <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-bounce [animation-delay:-0.3s]" />
          <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-bounce [animation-delay:-0.15s]" />
          <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-bounce" />
        </span>
        <span className="text-xs text-gray-400">{label}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Record renderers
// ---------------------------------------------------------------------------

// Most "user" records in a Claude transcript aren't things the human typed: they're
// slash-command invocations and injected <system-reminder>/<local-command-stdout>
// blocks. Turn a command into a chip, strip the injected wrappers, and only show a
// real "you" bubble when genuine prose remains.
// Claude Code wraps pasted input in a marker pair, and Maestro's composer ALWAYS
// pastes (that is how injection avoids tmux interpreting your words as keys), so a
// long message you typed in the chat comes back wrapped in these. The content between
// them is your text verbatim — only the markers need to go. Note the closing marker
// repeats the id (`</pasted_content id="5576">`), so it isn't a well-formed end tag
// and a naive `</pasted_content>` match misses it.
const PASTED_WRAPPER = /<\/?pasted_content(?:\s+id="[^"]*")?\s*>/g;

function cleanUserText(text) {
  if (typeof text !== 'string') return { kind: 'text', text: '' };
  if (text.includes('pasted_content')) text = text.replace(PASTED_WRAPPER, '').trim();
  const cmd = text.match(/<command-name>\s*\/?([^<]+?)\s*<\/command-name>/);
  if (cmd) {
    const args = (text.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1];
    return { kind: 'command', name: cmd[1].trim(), args: (args || '').trim() };
  }
  // Background-task completion notices are injected as user records but aren't things
  // the human typed — surface them as a system notification, not a "you" bubble.
  const tn = text.match(/<task-notification>([\s\S]*?)<\/task-notification>/);
  if (tn) {
    const rest = text
      .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
      .trim();
    if (!rest) {
      const body = tn[1];
      const summary = (body.match(/<summary>([\s\S]*?)<\/summary>/) || [])[1] || '';
      const status = (body.match(/<status>([\s\S]*?)<\/status>/) || [])[1] || '';
      return { kind: 'notification', summary: summary.trim(), status: status.trim() };
    }
  }
  const t = text
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, '')
    .trim();
  return { kind: 'text', text: t };
}

/**
 * A Maestro task message -- an assignment delivered to a worker, or a result
 * returned to the requester.
 *
 * These are injected into the agent's session as text, which is indistinguishable
 * from the human typing, so the transcript records them as role:"user" and the chat
 * rendered them as Dave's own messages. Exactly the complaint that started all the
 * other injected-block work, except this time Maestro itself was the author.
 *
 * Shown, not hidden: a handoff between agents is real conversation and worth
 * seeing. It just needs to be attributed to the machinery rather than to a person.
 */
const MAESTRO_TASK_RE = /^\s*\[maestro-task ([0-9a-f-]{36})\]\s*(.*)$/;

function maestroTaskMessage(text) {
  const first = String(text || '').split('\n', 1)[0];
  const m = MAESTRO_TASK_RE.exec(first);
  if (!m) return null;
  const rest = String(text).split('\n').slice(1).join('\n').trim();
  return { id: m[1], headline: (m[2] || '').trim(), body: rest };
}

function TaskMessageCard({ info }) {
  const [open, setOpen] = useState(false);
  const done = /completed/i.test(info.headline);
  const bad = /blocked|failed/i.test(info.headline);
  const tone = bad ? 'amber' : done ? 'emerald' : 'sky';
  return (
    <div className="flex justify-start">
      <div className={`min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded-lg border px-3 py-2 border-${tone}-500/40 bg-${tone}-950/20`}>
        <div className="flex items-center gap-2">
          <span className={`text-[11px] uppercase tracking-wide text-${tone}-300`}>
            {info.headline ? `Agent task — ${info.headline}` : 'Agent task'}
          </span>
          <span className="ml-auto text-[10px] text-gray-500 font-mono">{info.id.slice(0, 8)}</span>
        </div>
        {info.body && (
          <>
            <div className={`mt-1 text-sm text-gray-200 whitespace-pre-wrap break-words ${open ? '' : 'line-clamp-3'}`}>
              {info.body}
            </div>
            {info.body.length > 180 && (
              <button type="button" onClick={() => setOpen((v) => !v)} className="mt-1 text-[11px] text-gray-500 hover:text-gray-300">
                {open ? 'show less' : 'show all'}
              </button>
            )}
          </>
        )}
        <div className="mt-1 text-[10px] text-gray-500">Sent by Maestro on another agent's behalf — not by you.</div>
      </div>
    </div>
  );
}

const KEEPALIVE_RE = /^\s*\[maestro keepalive\]/;

function renderUserPrompt(rec) {
  const content = rec.message?.content;
  const raw =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        : '';
  const c = cleanUserText(raw);
  // After cleaning, not before: delivery uses bracketed paste, so Claude records the
  // text wrapped in <pasted_content id="...">. Checking the raw first line never saw
  // the marker and the card silently never rendered on the Claude side.
  const task = c.kind === 'text' ? maestroTaskMessage(c.text) : null;
  if (task) return <TaskMessageCard info={task} />;
  // Maestro's cache keep-alive (server/services/cacheKeepalive.js) sends the same
  // paragraph every few minutes to an idle agent. Shown in full it buried the real
  // conversation; a marker that one was sent is all a reader needs.
  if (c.kind === 'text' && KEEPALIVE_RE.test(c.text)) {
    const ms = recordTimeMs(rec);
    return (
      <div className="flex justify-center my-0.5">
        <div
          className="inline-flex items-center gap-1.5 text-[10px] text-gray-500 border border-gray-800 rounded-full px-2 py-px"
          title={c.text}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-gray-600" aria-hidden="true" />
          {/\[status\]/.test(c.text) ? 'asked for a status' : 'keep-alive sent'}{ms ? ` · ${new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}
        </div>
      </div>
    );
  }
  if (c.kind === 'command') {
    return (
      <div className="flex justify-end">
        <div className="text-[11px] text-gray-400 bg-gray-800/60 border border-gray-700 rounded-full px-2.5 py-0.5">
          ran <span className="text-blue-300 font-mono">/{c.name}</span>
          {c.args ? <span className="text-gray-500 font-mono"> {c.args}</span> : null}
        </div>
      </div>
    );
  }
  if (c.kind === 'notification') {
    const failed = /fail|error/i.test(c.status);
    return (
      <div className="flex justify-center my-1">
        <div className={`inline-flex items-center gap-1.5 max-w-full md:max-w-[92%] text-[11px] rounded-full border px-3 py-0.5 ${failed ? 'text-red-300 border-red-700/50 bg-red-900/20' : 'text-gray-400 border-gray-700 bg-gray-800/60'}`}>
          <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
          </svg>
          <span className="truncate">{c.summary || 'Task notification'}{c.status && !/^completed$/i.test(c.status) ? ` · ${c.status}` : ''}</span>
        </div>
      </div>
    );
  }
  if (!c.text) return null; // pure system-reminder / injected block -> render nothing
  return (
    <div className="flex justify-end">
      <div className="min-w-0 max-w-[85%] rounded-lg bg-blue-600/20 border border-blue-500/30 px-3 py-2">
        <div className="text-[10px] uppercase tracking-wide text-blue-300/70 mb-0.5">you</div>
        <Markdown>{c.text}</Markdown>
      </div>
    </div>
  );
}

function renderToolResults(rec, ctx) {
  const blocks = rec.message?.content;
  if (!Array.isArray(blocks)) return null;
  const skip = (ctx && ctx.sentFileIds) || null;
  const results = blocks.filter(
    (b) => b && b.type === 'tool_result' && !(skip && b.tool_use_id && skip.has(b.tool_use_id)),
  );
  if (results.length === 0) return null;
  // Edit/Write/MultiEdit results carry a ready-made diff in toolUseResult.structuredPatch.
  const diff = rec.toolUseResult && Array.isArray(rec.toolUseResult.structuredPatch)
    ? rec.toolUseResult.structuredPatch
    : null;
  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full space-y-1">
        {results.map((r, i) => (
          <ToolResultCard
            key={`${rec.uuid}-${i}`}
            result={r}
            onImage={ctx && ctx.onImage}
            isError={!!r.is_error}
            diff={i === 0 ? diff : null}
          />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Codex transcript rendering
// ---------------------------------------------------------------------------
// Codex's rollout JSONL differs from Claude's: each line is {timestamp,type,payload}.
// Render user/assistant text from event_msg (user_message / agent_message) and tool
// activity from response_item (custom_tool_call / _output). Reasoning is encrypted,
// and response_item messages duplicate the event_msg text, so both are skipped.

function codexOutputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output.map((o) => (o && typeof o.text === 'string' ? o.text : '')).join('');
  }
  return '';
}

// Dedupe key for a Codex record (they carry no uuid; tail replays from the top).
function codexKey(rec) {
  const p = (rec && rec.payload) || {};
  const c = p.message || p.input || (Array.isArray(p.output) ? codexOutputText(p.output) : '') || '';
  return `${rec.timestamp || ''}|${rec.type || ''}:${p.type || ''}|${p.call_id || p.id || ''}|${String(c).slice(0, 60)}`;
}

// Codex reports every custom_tool_call as name 'exec'; the real tool is encoded in
// the JS input (tools.apply_patch / update_plan / web__run / view_image / exec_command).
function codexToolName(input) {
  const s = typeof input === 'string' ? input : '';
  const m = s.match(/tools\.(apply_patch|update_plan|web__run|view_image|exec_command|build_meta)\b/);
  return m ? m[1] : 'exec_command';
}

function codexToolSummary(tool, input) {
  const s = typeof input === 'string' ? input : (() => { try { return JSON.stringify(input); } catch { return ''; } })();
  const unq = (x) => { try { return JSON.parse(`"${x}"`); } catch { return x; } };
  if (tool === 'exec_command') {
    const m = s.match(/"cmd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) return unq(m[1]);
    const arr = [...s.matchAll(/\[\s*"[^"]*"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]/g)].map((x) => unq(x[1]));
    if (arr.length) return arr.join('\n');
  }
  if (tool === 'web__run') {
    const qs = [...s.matchAll(/"(?:q|query|prompt|search_query)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((x) => unq(x[1]));
    if (qs.length) return qs.join('\n');
  }
  if (tool === 'view_image') {
    const paths = [...s.matchAll(/"((?:\/|\.\/)[^"]+?\.(?:png|jpe?g|gif|webp|pdf|svg))"/gi)].map((x) => x[1]);
    if (paths.length) return paths.join('\n');
  }
  return s.replace(/\s+/g, ' ').trim().slice(0, 400);
}

// Parse a Codex tools.update_plan input into checklist items.
function codexPlanItems(input) {
  const s = typeof input === 'string' ? input : '';
  return [...s.matchAll(/step\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*status\s*:\s*"(\w+)"/g)].map((m) => ({
    label: (() => { try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; } })(),
    status: m[2],
  }));
}

function CodexToolCard({ input }) {
  const tool = codexToolName(input);
  if (tool === 'apply_patch') return null; // the patch_apply_end card renders the result
  if (tool === 'update_plan') {
    const items = codexPlanItems(input);
    if (items.length) return <ChecklistCard title="Plan" items={items} />;
  }
  const label = tool === 'exec_command' ? 'exec' : tool.replace(/__/g, ' ');
  const summary = codexToolSummary(tool, input);
  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded border border-gray-700 bg-gray-800/60 px-2.5 py-1.5">
        <div className="flex items-center gap-1.5 text-xs">
          <svg className="w-3.5 h-3.5 text-blue-300 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z" />
          </svg>
          <span className="font-medium text-blue-300">{label}</span>
        </div>
        {summary && (
          <pre className="mt-1 text-xs text-gray-300 font-mono whitespace-pre-wrap break-words max-h-40 overflow-auto">
            {summary}
          </pre>
        )}
      </div>
    </div>
  );
}

// Codex edits files via a patch tool; event_msg/patch_apply_end reports the result
// (success + a changes map path->{type: add|update|delete}, or an "A /path" stdout).
function CodexPatchCard({ payload }) {
  const changes = payload && payload.changes && typeof payload.changes === 'object' ? payload.changes : null;
  let files = [];
  if (changes) {
    files = Object.entries(changes).map(([p, c]) => ({ path: p, type: (c && c.type) || 'update', diff: c && c.unified_diff }));
  } else if (typeof payload.stdout === 'string') {
    files = payload.stdout.split('\n')
      .map((l) => l.match(/^\s*([AMD])\s+(.+\S)\s*$/))
      .filter(Boolean)
      .map((m) => ({ path: m[2], type: { A: 'add', M: 'update', D: 'delete' }[m[1]] }));
  }
  const ok = payload.success !== false;
  const mark = { add: '+', update: '~', delete: '−' };
  const col = { add: 'text-green-400', update: 'text-blue-300', delete: 'text-red-400' };
  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 rounded border border-gray-700 bg-gray-800/60 px-2.5 py-1.5">
        <div className="flex items-center gap-1.5 text-xs">
          <svg className="w-3.5 h-3.5 text-blue-300 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
          </svg>
          <span className="font-medium text-blue-300">
            {ok ? 'Edited' : 'Edit failed'}{files.length ? ` · ${files.length} file${files.length === 1 ? '' : 's'}` : ''}
          </span>
        </div>
        {files.length > 0 && (
          <div className="mt-1 space-y-1">
            {files.map((f, i) => (
              <div key={i}>
                <div className="text-xs font-mono truncate">
                  <span className={col[f.type] || 'text-gray-400'}>{mark[f.type] || '~'}</span>{' '}
                  <FileLink path={f.path} className="text-blue-400 hover:text-blue-300 underline">{f.path}</FileLink>
                </div>
                {f.diff && <div className="mt-0.5"><DiffView text={f.diff} /></div>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function toFileList(v) {
  if (Array.isArray(v)) return v.filter((f) => typeof f === 'string' && f);
  if (typeof v === 'string' && v.trim()) {
    const t = v.trim();
    if (t.startsWith('[')) {
      try { return toFileList(JSON.parse(t)); } catch { /* fall through to single path */ }
    }
    return [t];
  }
  return [];
}

/**
 * A file the agent deliberately handed to the user via SendUserFile, rendered the
 * way the desktop apps do: the caption as the message, and each file as a real
 * attachment — images inline, anything else as an openable row — rather than a
 * generic tool card showing a JSON blob of paths.
 *
 * `display: "render"` means show it inline; `"attach"` means present it as a
 * download. Paths are absolute on the AGENT's host, so they go through the same
 * per-agent file endpoint as every other file link (which is confined to the
 * working dir plus MAESTRO_FILE_ROOTS, and /tmp is in there by default — which is
 * where the scratchpad these usually come from lives).
 */
function SentFileCard({ block }) {
  const { openFile, agentId } = useContext(ChatAgentContext) || {};
  // Unlike the desktop apps — which upload a copy of the file — we serve it from the
  // agent's own filesystem, so a file that has since been deleted (these usually live
  // in an ephemeral scratchpad) would render as a broken image. Fall back to the
  // attachment row, which states plainly that it is no longer there.
  const [broken, setBroken] = useState(() => new Set());
  const input = block.input || {};
  // `files` is normally an array, but it has also been recorded as a JSON-encoded
  // string (and could plausibly be one bare path), so coerce rather than drop it.
  const files = toFileList(input.files);
  const caption = typeof input.caption === 'string' ? input.caption : '';
  const inline = input.display !== 'attach';
  const failed = /error|fail/i.test(String(input.status || ''));
  if (!files.length) return null;
  const urlFor = (f) => `/api/agents/${encodeURIComponent(agentId)}/file?path=${encodeURIComponent(f)}`;

  return (
    <div className={`rounded-lg border px-3 py-2 ${failed ? 'border-red-700/50 bg-red-950/20' : 'border-gray-700 bg-gray-800/40'}`}>
      <div className="flex items-center gap-1.5 text-[11px] text-gray-400 mb-1.5">
        <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" />
        </svg>
        <span>{files.length === 1 ? 'Sent you a file' : `Sent you ${files.length} files`}</span>
      </div>
      {caption && <div className="text-sm text-gray-200 mb-2"><Markdown>{caption}</Markdown></div>}
      <div className="space-y-2">
        {files.map((f) => {
          const name = String(f).split('/').pop();
          const isImg = IMAGE_EXTS.has(fileExt(f));
          const gone = broken.has(f);
          if (inline && isImg && !gone) {
            return (
              <img
                key={f}
                src={urlFor(f)}
                alt={name}
                loading="lazy"
                title={openFile ? `Open ${name}` : name}
                onClick={openFile ? () => openFile(f) : undefined}
                onError={() => setBroken((prev) => new Set(prev).add(f))}
                className={`max-w-full max-h-[26rem] object-contain object-left rounded border border-gray-700 ${openFile ? 'cursor-zoom-in' : ''}`}
              />
            );
          }
          return (
            <div key={f} className="flex items-center gap-2 rounded border border-gray-700 bg-gray-900/50 px-2 py-1.5">
              <svg className="w-4 h-4 flex-shrink-0 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
              </svg>
              <button
                type="button"
                onClick={openFile && !gone ? () => openFile(f) : undefined}
                disabled={gone}
                className={`flex-1 min-w-0 text-left text-sm truncate font-mono ${gone ? 'text-gray-500 line-through' : 'text-blue-300 hover:text-blue-200'}`}
                title={f}
              >
                {name}
              </button>
              {gone ? (
                <span className="text-[11px] text-gray-500 flex-shrink-0">no longer on disk</span>
              ) : (
                <a href={`${urlFor(f)}&download=1`} download={name}
                   className="text-[11px] text-gray-400 hover:text-white flex-shrink-0">Download</a>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Split a Claude record into a message part (user/assistant text) and a tool part
// (thinking + tool_use cards, or tool_result cards); toolCount = number of tool_use
// calls. Lets messages-only mode collapse a run of tool activity into one marker.
/**
 * What should stay visible when "Messages only" hides tool activity.
 *
 * Hiding tool calls is about hiding NOISE, and a picture is the opposite of noise:
 * a screenshot the agent took, a plot it produced, a file it handed over. Those are
 * the parts of a tool run you actually want to look at, so they are pulled out and
 * shown inline while the surrounding command output stays collapsed.
 *
 * Covers both transcript shapes: Claude tool_result blocks
 * ({type:'image',source:{base64}}) and Codex tool output ({type:'input_image'}).
 */
function imageSourcesIn(blocks) {
  if (!Array.isArray(blocks)) return [];
  const out = [];
  blocks.forEach((b) => {
    if (!b) return;
    if (b.type === 'image' && b.source?.type === 'base64') {
      out.push(`data:${b.source.media_type};base64,${b.source.data}`);
    } else if (b.type === 'input_image' && typeof b.image_url === 'string' && b.image_url.startsWith('data:')) {
      out.push(b.image_url);
    } else if (b.type === 'tool_result') {
      out.push(...imageSourcesIn(b.content));
    }
  });
  return out;
}

function InlineImages({ srcs, onImage }) {
  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full space-y-1">
        {srcs.map((src, i) => (
          <button
            key={i}
            type="button"
            onClick={() => onImage && onImage(src)}
            title="Click to view full size"
            className="block w-full text-left"
          >
            <img src={src} alt="" className="max-w-full max-h-[26rem] object-contain object-left rounded border border-gray-700 cursor-zoom-in" />
          </button>
        ))}
      </div>
    </div>
  );
}

// The parts of a record worth showing even with tool activity hidden: files the agent
// handed over, and any image it produced. Returns null when there is nothing visual.
// A published artifact is a link the reader is meant to click, but it arrives
// buried in a tool_result: collapsed behind a disclosure in the full view, and
// swept into the activity marker entirely in messages-only. So the one actionable
// thing the tool produced is the one thing you cannot see. Lift it out.
const ARTIFACT_URL_RE = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]+/g;

function artifactUrlsIn(blocks) {
  if (!Array.isArray(blocks)) return [];
  const out = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object' || b.type !== 'tool_result') continue;
    const c = b.content;
    const text = typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c.filter((x) => x && typeof x.text === 'string').map((x) => x.text).join('\n')
        : '';
    for (const m of text.matchAll(ARTIFACT_URL_RE)) out.push(m[0]);
  }
  // Republishing the same page returns the same URL every time (52 such results for
  // one artifact in tms-claude), so dedupe or the chat fills with the same link.
  return Array.from(new Set(out));
}

function ArtifactCard({ urls }) {
  return (
    <div className="flex justify-start">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full my-1 space-y-1">
        {urls.map((u) => (
          <a
            key={u}
            href={u}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2 rounded-lg border border-violet-500/50 bg-violet-950/20 px-3 py-2 hover:bg-violet-900/30 transition-colors"
          >
            <svg className="w-4 h-4 flex-shrink-0 text-violet-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
              <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
            </svg>
            <span className="min-w-0">
              <span className="block text-sm text-violet-200">Published artifact</span>
              <span className="block text-[11px] text-violet-300/70 truncate">{u}</span>
            </span>
          </a>
        ))}
      </div>
    </div>
  );
}

function artifactPartOf(rec) {
  const content = rec && rec.message && rec.message.content;
  const urls = artifactUrlsIn(Array.isArray(content) ? content : null);
  return urls.length ? <ArtifactCard urls={urls} /> : null;
}

function visualPartOf(rec, ctx) {
  const content = rec && rec.message && rec.message.content;
  if (Array.isArray(content)) {
    const sent = content.filter((b) => b && b.type === 'tool_use' && b.name === 'SendUserFile');
    if (sent.length) {
      return (
        <div className="flex justify-start">
          <div className="min-w-0 max-w-full md:max-w-[92%] w-full space-y-1">
            {sent.map((b, i) => <SentFileCard key={b.id || i} block={b} />)}
          </div>
        </div>
      );
    }
  }
  const srcs = imageSourcesIn(Array.isArray(content) ? content : null)
    .concat(rec && rec.payload ? imageSourcesIn(rec.payload.output) : []);
  if (srcs.length) return <InlineImages srcs={srcs} onImage={ctx && ctx.onImage} />;
  return null;
}

/**
 * A time marker between messages, the way a messaging app does it: not on every
 * message, only where there is a real gap. Agent sessions are bursty — minutes of
 * tool work, then hours idle — so the useful question is "when did this part
 * happen?", and a stamp on every line would be noise answering it.
 */
const TIME_GAP_MS = 5 * 60 * 1000;

function recordTimeMs(rec) {
  const t = rec && (rec.timestamp || (rec.payload && rec.payload.timestamp));
  if (!t) return null;
  const ms = new Date(t).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function formatSeparator(ms) {
  const d = new Date(ms);
  const now = new Date();
  // Locale-aware so it follows the viewer's 12/24h preference rather than imposing one.
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const sameDay = (a, b) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return time;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return `Yesterday ${time}`;
  const days = (now - d) / 86400000;
  if (days < 7) return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return `${d.toLocaleDateString(undefined, opts)}, ${time}`;
}

function TimeSeparator({ ms }) {
  return (
    <div className="flex items-center gap-2 my-2 select-none" title={new Date(ms).toLocaleString()}>
      <div className="flex-1 h-px bg-gray-700/60" />
      <span className="text-[10px] uppercase tracking-wide text-gray-500">{formatSeparator(ms)}</span>
      <div className="flex-1 h-px bg-gray-700/60" />
    </div>
  );
}

// Where the agent's context was cleared (or forked): everything above is an earlier
// session, loaded on demand; the agent itself no longer remembers it.
function SessionDivider() {
  return (
    <div className="flex items-center gap-3 my-3 text-[11px] text-gray-500" role="separator">
      <div className="flex-1 border-t border-dashed border-gray-700" />
      <span title="The agent started a fresh session here; it does not remember what is above">
        context cleared — earlier session above
      </span>
      <div className="flex-1 border-t border-dashed border-gray-700" />
    </div>
  );
}

function claudeParts(rec, ctx) {
  if (rec.type === 'session_divider') return { message: <SessionDivider key={rec.uuid} />, tool: null, toolCount: 0 };
  if (rec.type === 'assistant') {
    const content = rec.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    const msg = [];
    const tool = [];
    let toolCount = 0;
    blocks.forEach((block, i) => {
      if (!block) return;
      const key = `${rec.uuid}-${i}`;
      if (block.type === 'text') {
        // A bare "." is the agent's whole answer to a keep-alive with nothing to do;
        // the keep-alive marker already says that happened.
        if (block.text && block.text.trim() && block.text.trim() !== '.') msg.push(<Markdown key={key}>{block.text}</Markdown>);
      } else if (block.type === 'thinking') {
        // `thinkingDisplay: "updates"` marks a thinking block the model wrote FOR
        // the user: Claude Code's progress-update feature, which the TUI surfaces
        // as a visible bullet rather than as reasoning. Collapsing it with ordinary
        // thinking is why Dave kept seeing status messages in the terminal that
        // never appeared in chat -- 1,884 of them across these transcripts,
        // including "Four decisions need your input", which was the whole point of
        // the message.
        if (rec.thinkingDisplay === 'updates' && block.thinking && block.thinking.trim()) {
          msg.push(<ProgressUpdate key={key} text={block.thinking} />);
        } else {
          tool.push(<ThinkingBlock key={key} text={block.thinking} />);
        }
      } else if (block.type === 'tool_use') {
        toolCount += 1;
        if (block.name === 'SendUserFile') {
          tool.push(<SentFileCard key={key} block={block} />);
        } else if (block.name === 'AskUserQuestion') {
          const rt = ctx && ctx.results ? ctx.results[block.id] : undefined;
          const answered = rt !== undefined;
          tool.push(<QuestionCard key={key} block={block} answered={answered} chosen={answered ? parseAnswers(rt) : null} onAnswer={ctx && ctx.onAnswer} />);
        } else {
          tool.push(<ToolUseCard key={key} block={block} />);
        }
      }
    });
    return {
      message: msg.length ? <div className="flex justify-start"><div className="min-w-0 max-w-full md:max-w-[92%] space-y-1">{msg}</div></div> : null,
      tool: tool.length ? <div className="flex justify-start"><div className="min-w-0 max-w-full md:max-w-[92%] space-y-1">{tool}</div></div> : null,
      toolCount,
    };
  }
  if (rec.type === 'user') {
    if (rec.isMeta) return { message: null, tool: null, toolCount: 0 };
    // The compaction summary is written back as a `user` turn, so without this it
    // renders in the blue "you" bubble as if Dave had pasted the whole recap.
    if (rec.isCompactSummary) {
      const c = rec.message?.content;
      const text = typeof c === 'string'
        ? c
        : (Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '');
      return { message: <CompactionNotice key={rec.uuid} text={text} />, tool: null, toolCount: 0 };
    }
    const content = rec.message?.content;
    const hasToolResult = Array.isArray(content) && content.some((b) => b && b.type === 'tool_result');
    if (hasToolResult) return { message: null, tool: renderToolResults(rec, ctx), toolCount: 0 };
    return { message: renderUserPrompt(rec), tool: null, toolCount: 0 };
  }
  return { message: null, tool: null, toolCount: 0 };
}

// Codex injects turns of its own as role:"user" — the goal context it feeds itself,
// a per-turn <environment_context> (date, cwd, sandbox and network policy), a plugin
// advert, and an interruption marker. Rendered naively each is machinery wearing a
// "you" label, which is both wrong and drowns the real conversation. Same problem,
// and same treatment, as Claude's <task-notification>.
//
// An allowlist deliberately, rather than "any message that opens with a tag": real
// messages do open with tags — one session has 134 blocks beginning with a literal
// "<no retained transcript delta entries>" — and a general rule would eat them.
const INJECTED_BLOCKS = {
  // Carries the turn's objective, so it is worth a marker you can open.
  codex_internal_context: { show: true },
  // Brief, and it explains an abrupt stop in the conversation.
  turn_aborted: { show: true, label: 'Turn interrupted' },
  // Boilerplate, re-sent verbatim every single turn (93 times in one em-sim
  // session). Nothing a reader needs mid-scroll, and one pill per turn would be its
  // own kind of noise — so these drop out entirely, the way isMeta records do.
  environment_context: { show: false },
  recommended_plugins: { show: false },
};

// Codex also feeds itself the project's AGENTS.md as a user turn, and this one is
// not tag-shaped: it opens with a markdown heading -- "# AGENTS.md instructions for
// <path>" -- then an <INSTRUCTIONS> block, usually with an <environment_context>
// appended. The allowlist below cannot see it, because the text does not START with
// a tag, which is how it kept arriving in chat wearing Dave's name.
//
// Dropped rather than pilled: it is re-sent constantly (85 times in one em-sim
// session), byte-identical every time, and the content is just the repo's own
// AGENTS.md -- readable in the repo, and 85 pills would be their own noise.
// Both conditions required so a human pasting a line about AGENTS.md is untouched.
const AGENTS_MD_INJECTION = /^\s*#\s*AGENTS\.md instructions for\s+\S/;

function codexInjectedBlock(text) {
  if (AGENTS_MD_INJECTION.test(text || '') && /<INSTRUCTIONS>/.test(text || '')) {
    return { hidden: true };
  }
  const m = /^\s*<([a-z_][a-z0-9_]*)\b([^>]*)>/.exec(text || '');
  const spec = m && INJECTED_BLOCKS[m[1]];
  if (!spec) return null;
  if (!spec.show) return { hidden: true };
  const src = (/source="([^"]+)"/.exec(m[2]) || [])[1];
  // The objective when the block has one, else the block's own body, so opening the
  // pill always shows what was actually injected.
  const body = (/<objective>([\s\S]*?)<\/objective>/.exec(text)
    || new RegExp(`^\\s*<${m[1]}\\b[^>]*>([\\s\\S]*?)</${m[1]}>`).exec(text)
    || [])[1] || '';
  return { title: spec.label || `Codex ${src || 'internal'} context`, objective: body.trim() };
}

/**
 * Codex replays earlier user turns into the rollout.
 *
 * On `/goal` continuation and on resume it re-emits the prior conversation, so a
 * message typed ONCE is recorded several times -- measured in one em-sim session:
 * Dave's "You are approved to spend up to $100..." appears 5 times, alongside 18
 * re-injections of the goal. Rendering each occurrence as a fresh blue "you"
 * bubble makes it look like he keeps repeating himself, and buries the one turn he
 * actually just sent.
 *
 * Only exact repeats above REPLAY_MIN_CHARS are collapsed. Short messages are left
 * alone deliberately: "yes", "ok", "continue" are things a person really does send
 * twice, and silently swallowing the second would be worse than the noise.
 */
const REPLAY_MIN_CHARS = 60;

function ReplayedUserMarker({ text }) {
  const [open, setOpen] = useState(false);
  const first = text.replace(/\s+/g, ' ').slice(0, 60);
  return (
    <div className="flex justify-end my-0.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="max-w-[85%] text-left text-[11px] text-gray-500 hover:text-gray-300 border border-gray-700/70 bg-gray-800/40 rounded px-2 py-0.5"
        title="Codex replayed an earlier message of yours; you did not send it again"
      >
        {open ? text : `↻ repeated by Codex: "${first}${text.length > 60 ? '…' : ''}"`}
      </button>
    </div>
  );
}

// A collapsed marker for one of those injected blocks: says what it is, and opens
// to show the objective so the goal is still inspectable from chat.
function CodexContextPill({ info }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex justify-center my-1">
      <div className="min-w-0 max-w-full md:max-w-[92%]">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 text-[11px] text-gray-500 hover:text-gray-300 border border-gray-700 bg-gray-800/60 rounded-full px-3 py-0.5"
          title="Injected by Codex, not sent by you"
        >
          <svg className={`w-3 h-3 flex-shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          <span>{info.title}</span>
        </button>
        {open && info.objective && (
          <div className="mt-1 text-[11px] text-gray-400 whitespace-pre-wrap break-words border border-gray-700/70 rounded p-2 bg-gray-900/60">
            {info.objective}
          </div>
        )}
      </div>
    </div>
  );
}

// Text of a `response_item`/`message` record: content is an array of
// {type:input_text|output_text|text, text}. Returns '' when there is nothing.
function codexMessageText(p) {
  const c = p && p.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .filter((b) => b && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

// The same message/tool split for a single Codex record.
function codexPart(rec, ctx) {
  const p = rec.payload || {};
  if (rec.type === 'event_msg' && p.type === 'user_message' && p.message) {
    const internal = codexInjectedBlock(p.message);
    if (internal) {
      if (internal.hidden) return { message: null, tool: null, toolCount: 0 };
      // The goal block is re-injected verbatim every turn (18 times in one session).
      // The first is worth a pill -- it is the objective being pursued -- but the
      // rest say nothing new, and the comment on environment_context above already
      // settled that one pill per turn is its own kind of noise.
      const key1 = `${internal.title}\u0000${internal.objective}`;
      if (ctx && ctx.seenPills) {
        if (ctx.seenPills.has(key1)) return { message: null, tool: null, toolCount: 0 };
        ctx.seenPills.add(key1);
      }
      return { message: <CodexContextPill info={internal} />, tool: null, toolCount: 0 };
    }
    const task = maestroTaskMessage(p.message);
    if (task) return { message: <TaskMessageCard info={task} />, tool: null, toolCount: 0 };
    const body1 = String(p.message).trim();
    if (ctx && ctx.seenUserTexts) {
      if (body1.length >= REPLAY_MIN_CHARS && ctx.seenUserTexts.has(body1)) {
        return { message: <ReplayedUserMarker text={body1} />, tool: null, toolCount: 0 };
      }
      ctx.seenUserTexts.add(body1);
    }
    return {
      message: (
        <div className="flex justify-end">
          <div className="min-w-0 max-w-[85%] rounded-lg bg-blue-600/20 border border-blue-500/30 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wide text-blue-300/70 mb-0.5">you</div>
            <Markdown>{p.message}</Markdown>
          </div>
        </div>
      ),
      tool: null, toolCount: 0,
    };
  }
  if (rec.type === 'event_msg' && p.type === 'agent_message' && p.message) {
    return { message: <div className="flex justify-start"><div className="min-w-0 max-w-full md:max-w-[92%] space-y-1"><Markdown>{p.message}</Markdown></div></div>, tool: null, toolCount: 0 };
  }
  if (rec.type === 'response_item' && p.type === 'custom_tool_call') {
    if (codexToolName(p.input) === 'apply_patch') return { message: null, tool: null, toolCount: 0 };
    return { message: null, tool: <CodexToolCard input={p.input} />, toolCount: 1 };
  }
  if (rec.type === 'response_item' && p.type === 'custom_tool_call_output') {
    // Pass the raw output through so ToolResultCard renders embedded images
    // (Codex view_image / script plots come back as input_image data URLs), not
    // just the text. Skip only when there's neither text nor an image.
    const out = p.output;
    const hasImage = Array.isArray(out) && out.some((b) => b && ((b.type === 'input_image' && b.image_url) || (b.type === 'image' && b.source)));
    if (!codexOutputText(out).trim() && !hasImage) return { message: null, tool: null, toolCount: 0 };
    return { message: null, tool: <ToolResultCard result={{ content: out }} onImage={ctx && ctx.onImage} />, toolCount: 0 };
  }
  // Codex 0.153.4 stopped emitting event_msg user_message/agent_message records:
  // a session now carries ONLY `response_item`/`message` with a role. Those used to
  // be skipped as duplicates of the event_msg text, which meant a 0.153.4 session
  // rendered as a completely empty chat. Render them, but only when this transcript
  // has no event_msg twin for the same text — a session resumed across the version
  // change contains both formats and would otherwise show every message twice.
  if (rec.type === 'response_item' && p.type === 'message') {
    const role = p.role;
    if (role !== 'user' && role !== 'assistant') return { message: null, tool: null, toolCount: 0 };
    const text = codexMessageText(p);
    if (!text) return { message: null, tool: null, toolCount: 0 };
    if (ctx && ctx.codexEventTexts && ctx.codexEventTexts.has(text)) {
      return { message: null, tool: null, toolCount: 0 };
    }
    if (role === 'user') {
      const internal = codexInjectedBlock(text);
      if (internal) {
        if (internal.hidden) return { message: null, tool: null, toolCount: 0 };
        const key2 = `${internal.title}\u0000${internal.objective}`;
        if (ctx && ctx.seenPills) {
          if (ctx.seenPills.has(key2)) return { message: null, tool: null, toolCount: 0 };
          ctx.seenPills.add(key2);
        }
        return { message: <CodexContextPill info={internal} />, tool: null, toolCount: 0 };
      }
      const task = maestroTaskMessage(text);
      if (task) return { message: <TaskMessageCard info={task} />, tool: null, toolCount: 0 };
      const body2 = String(text).trim();
      if (ctx && ctx.seenUserTexts) {
        if (body2.length >= REPLAY_MIN_CHARS && ctx.seenUserTexts.has(body2)) {
          return { message: <ReplayedUserMarker text={body2} />, tool: null, toolCount: 0 };
        }
        ctx.seenUserTexts.add(body2);
      }
      return {
        message: (
          <div className="flex justify-end">
            <div className="min-w-0 max-w-[85%] rounded-lg bg-blue-600/20 border border-blue-500/30 px-3 py-2">
              <div className="text-[10px] uppercase tracking-wide text-blue-300/70 mb-0.5">you</div>
              <Markdown>{text}</Markdown>
            </div>
          </div>
        ),
        tool: null, toolCount: 0,
      };
    }
    return { message: <div className="flex justify-start"><div className="min-w-0 max-w-full md:max-w-[92%] space-y-1"><Markdown>{text}</Markdown></div></div>, tool: null, toolCount: 0 };
  }
  if (rec.type === 'event_msg' && p.type === 'patch_apply_end') {
    return { message: null, tool: <CodexPatchCard payload={p} />, toolCount: 1 };
  }
  return { message: null, tool: null, toolCount: 0 };
}

// In messages-only mode a run of hidden tool activity collapses into this clickable
// marker; click to expand the real tool cards inline.
function CollapsedToolGroup({ count, children }) {
  const [open, setOpen] = useState(false);
  const label = count > 0 ? `${count} tool call${count === 1 ? '' : 's'}` : 'tool activity';
  return (
    <div className="flex justify-start my-0.5">
      <div className="min-w-0 max-w-full md:max-w-[92%] w-full">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex items-center gap-1.5 text-[11px] text-gray-500 hover:text-gray-300 border border-gray-700/70 rounded-full px-2 py-0.5 transition-colors"
        >
          <svg className={`w-3 h-3 flex-shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z" />
          </svg>
          {label}
        </button>
        {open && <div className="mt-1 space-y-1">{children}</div>}
      </div>
    </div>
  );
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'svg']);

// In-app file viewer for a working-dir file: markdown rendered via the safe
// <Markdown> pipeline, other text as a mono block, images/PDF inline; everything
// has a Download button (?download=1 forces an attachment).
function FileViewer({ agentId, path, onClose, variant = 'modal' }) {
  const [text, setText] = useState(null);
  const [err, setErr] = useState(null);
  const name = String(path).split('/').pop();
  const ext = fileExt(path);
  // An SVG is both a picture and source, so it gets a Rendered/Source toggle
  // rather than one or the other. Default to rendered — an agent that emits an SVG
  // is showing you a diagram.
  const isSvg = ext === 'svg';
  const [svgSource, setSvgSource] = useState(false);
  const isImage = IMAGE_EXTS.has(ext) && !(isSvg && svgSource);
  const isPdf = ext === 'pdf';
  const isMd = ext === 'md' || ext === 'markdown';
  // Text-ish: a known text/code ext, or a dotless name (Dockerfile, LICENSE, …).
  const isTextish = !isImage && !isPdf && (VIEWER_EXTS.has(ext) || !name.includes('.'));
  const url = `/api/agents/${encodeURIComponent(agentId)}/file?path=${encodeURIComponent(path)}`;
  const dlUrl = `${url}&download=1`;
  useEffect(() => {
    if (!isTextish) return; // images/pdf render by URL; binary is download-only
    let cancelled = false;
    setText(null);
    setErr(null);
    fetch(url)
      .then((r) => {
        if (r.ok) return r.text();
        const msg = r.status === 404 ? 'File not found'
          : r.status === 403 ? 'Path is outside the allowed directory'
          : `Request failed (HTTP ${r.status})`;
        return Promise.reject(new Error(msg));
      })
      .then((t) => { if (!cancelled) setText(t); })
      .catch((e) => { if (!cancelled) setErr(e.message); });
    return () => { cancelled = true; };
  }, [url, isTextish]);

  const popOut = () => { try { window.open(url, '_blank', 'noopener'); } catch { /* blocked */ } };

  const header = (
    <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-700 flex-shrink-0">
      <span className="text-sm text-gray-200 font-mono truncate flex-1 min-w-0" title={path}>{name}</span>
      {isSvg && (
        <button
          type="button"
          onClick={() => setSvgSource((v) => !v)}
          title={svgSource ? 'Show the rendered image' : 'Show the SVG source'}
          className="text-xs px-1.5 py-0.5 rounded border border-gray-600 text-gray-300 hover:text-white hover:border-gray-400"
        >
          {svgSource ? 'Rendered' : 'Source'}
        </button>
      )}
      {isHtmlPath(path) && (
        <a
          href={viewUrl(agentId, path)}
          target="_blank"
          rel="noopener noreferrer"
          title="Open as a web page in a new tab"
          className="text-xs px-1.5 py-0.5 rounded border border-gray-600 text-gray-300 hover:text-white hover:border-gray-400"
        >
          Open page
        </a>
      )}
      <a href={dlUrl} download={name} className="flex items-center gap-1 text-xs text-gray-300 hover:text-white" title="Download file">
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5 5-5M12 15V3" />
        </svg>
        Download
      </a>
      <button type="button" onClick={popOut} title="Open in a new tab" className="text-gray-400 hover:text-white">
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
        </svg>
      </button>
      <button type="button" onClick={onClose} title="Close" className="text-gray-400 hover:text-white">
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  );

  const body = (
    <div className="flex-1 min-h-0 overflow-auto p-4">
      {isImage ? (
        // SVGs are usually dark strokes on a transparent background, which is
        // invisible against the dark chat theme — give those a light backdrop.
        <img
          src={url}
          alt={name}
          className={`max-w-full mx-auto rounded ${isSvg ? 'bg-white p-2' : ''}`}
        />
      ) : isPdf ? (
        <iframe src={url} title={name} className="w-full h-[80dvh] rounded bg-white" />
      ) : !isTextish ? (
        <div className="text-gray-400 text-sm text-center py-8">No preview for this file type — use Download above.</div>
      ) : err ? (
        <div className="text-sm">
          <div className="text-red-400">{err}</div>
          <div className="text-gray-500 mt-1 font-mono text-xs break-all">{path}</div>
          <div className="text-gray-500 mt-2 text-xs">
            Relative paths are resolved against the agent&apos;s working directory. If the agent
            referenced a file in a different directory, use its full path.
          </div>
        </div>
      ) : text == null ? (
        <div className="text-gray-500 text-sm">Loading…</div>
      ) : isMd ? (
        <Markdown>{text}</Markdown>
      ) : (
        <pre className="text-xs font-mono text-gray-300 whitespace-pre-wrap break-words">{text}</pre>
      )}
    </div>
  );

  // Desktop: a full-height panel docked beside the chat. Mobile: a modal overlay.
  if (variant === 'panel') {
    // Fills its wrapper; the wrapper in ChatView owns the (resizable) width.
    return (
      <div className="flex flex-col h-full w-full min-w-0 bg-gray-900">
        {header}
        {body}
      </div>
    );
  }
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div className="bg-gray-900 border border-gray-700 rounded-lg w-full max-w-4xl max-h-[90dvh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        {header}
        {body}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ChatView
// ---------------------------------------------------------------------------

// Unsent composer text per agent, kept outside the component. Folding or unfolding a
// foldable (or rotating a tablet) crosses the compact/desktop line, which swaps the
// modal for the side panel and remounts ChatView; without this the draft vanished.
const composerDrafts = new Map();

function ChatView({ agentId, session, onMeta, headerSlot = null }) {
  const { sendAgentInput, answerAgentQuestion, getAgentPane, agentStates, agents } = useApp();
  // Desktop docks the file viewer as a side panel; mobile uses a modal (no room to dock).
  const isDesktop = !useCompactLayout();

  // Which provider's transcript format to render (Claude vs Codex). Kept in a ref
  // too, so the long-lived WebSocket onmessage closure dedupes with the right key.
  const provider = useMemo(
    () => (agents || []).find((a) => String(a.id) === String(agentId))?.config?.provider || 'claude',
    [agents, agentId]
  );
  const providerRef = useRef('claude');
  providerRef.current = provider;

  // Open a working-dir file in the in-app viewer; provided to file links via context.
  const openFile = useCallback((path) => setFileViewerPath(path), []);

  // Drag the divider to resize the file side panel. Width is measured from the
  // container's right edge, clamped so the chat keeps a usable minimum, and
  // persisted on release. The chat column stays a plain flex-1 div throughout,
  // so resizing never remounts the transcript (no scroll jump / re-fetch).
  const startFileResize = useCallback((e) => {
    e.preventDefault();
    let last = 0;
    const onMove = (ev) => {
      const el = outerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const max = Math.max(300, rect.width - 340); // keep >= ~340px of chat
      const w = Math.max(300, Math.min(rect.right - ev.clientX, max));
      last = w;
      setFilePanelWidth(w);
    };
    const onUp = () => {
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (last) { try { localStorage.setItem('maestro-file-panel-w', String(Math.round(last))); } catch { /* ignore */ } }
    };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);
  const chatCtx = useMemo(() => ({ agentId, openFile }), [agentId, openFile]);

  const [records, setRecords] = useState([]);
  const [connected, setConnected] = useState(false);
  const [banner, setBanner] = useState(null); // { type: 'error' | 'end', message }
  const [input, setInput] = useState(() => composerDrafts.get(agentId) || '');
  useEffect(() => {
    if (input) composerDrafts.set(agentId, input); else composerDrafts.delete(agentId);
  }, [agentId, input]);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(null);
  const blockingPromptRef = useRef(null);
  const [pendingSent, setPendingSent] = useState(false);
  // Files attached to the next message: each { id, name, size, status, path?, error? }.
  // Uploaded into the agent's working dir; the sent message references them by path.
  const [attachments, setAttachments] = useState([]);
  // id -> in-flight XMLHttpRequest, so a chip can actually be cancelled.
  const uploadXhrs = useRef(new Map());
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef(null);
  // Hidden until the initial history burst settles, so we reveal already pinned
  // at the bottom instead of visibly scrolling through the whole transcript.
  const [ready, setReady] = useState(false);
  const [lightbox, setLightbox] = useState(null); // full-size image src, or null
  const [fileViewerPath, setFileViewerPath] = useState(null); // in-app file viewer, or null
  // Width (px) of the desktop file side panel; drag-resizable and persisted.
  const [filePanelWidth, setFilePanelWidth] = useState(() => {
    try { const v = Number(localStorage.getItem('maestro-file-panel-w')); return v >= 280 ? v : 460; } catch { return 460; }
  });
  // "Messages only" hides all tool activity (calls, results, diffs, thinking); persisted.
  const [messagesOnly, setMessagesOnly] = useState(() => {
    try { return localStorage.getItem('maestro-chat-messages-only') === '1'; } catch { return false; }
  });
  const [activePrompt, setActivePrompt] = useState(null); // live select prompt, or null
  const [loginPrompt, setLoginPrompt] = useState(null);   // live /login widget, or null
  const [effortPrompt, setEffortPrompt] = useState(null); // live /effort slider, or null
  const [modelPrompt, setModelPrompt] = useState(null);   // live /model picker, or null
  const [paneModel, setPaneModel] = useState(null);       // {model, effort} read off the pane
  // "Load earlier" paging: chat opens on the last CHAT_TAIL_CAP lines; older history
  // is fetched on demand. atStart => the whole file is loaded (hide the button).
  // Starts false — only the server can say whether anything older exists, and it does
  // so on the first loadEarlier. Guessing from the opening burst is what broke this
  // before: the burst ends at a 180ms quiet gap, which a slow chunk trips mid-history,
  // and dropped lines mean a record count undercounts lines anyway. Both errors hid
  // the button on exactly the long transcripts that need it.
  const [atStart, setAtStart] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);

  const wsRef = useRef(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimeoutRef = useRef(null);
  const mountedRef = useRef(true);
  const seenUuidsRef = useRef(new Set());
  const scrollRef = useRef(null);
  const outerRef = useRef(null); // the chat|file-panel flex row (for resize math)
  const contentRef = useRef(null);
  const atBottomRef = useRef(true);
  const lastTopRef = useRef(0);
  const readyRef = useRef(false);
  const settleTimerRef = useRef(null);
  const textareaRef = useRef(null);
  const historyLimitRef = useRef(CHAT_TAIL_CAP);
  // Which session "load earlier" is paging: null = the live one, else the uuid of an
  // earlier session (before a /clear), reached once the live one's start is shown.
  const earlierSessionRef = useRef(null);
  const loadingEarlierRef = useRef(false);
  const pendingPrependRef = useRef(null); // { prevH, prevTop } while a load-earlier prepend settles

  const markReady = useCallback(() => {
    readyRef.current = true;
    setReady(true);
  }, []);

  // --- WebSocket connection (keyed on agentId via connect callback) ---------
  const connect = useCallback(() => {
    if (!agentId) return;
    if (
      wsRef.current &&
      (wsRef.current.readyState === WebSocket.OPEN ||
        wsRef.current.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/transcript?agent=${encodeURIComponent(agentId)}`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      if (!mountedRef.current) return;
      setConnected(true);
      setBanner(null);
      reconnectAttemptRef.current = 0;
    };

    ws.onmessage = (event) => {
      if (!mountedRef.current) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'record' && msg.record && typeof msg.record === 'object') {
        const rec = msg.record;
        // Every line in the burst pushes the reveal back, including uuid-less and
        // duplicate ones that never reach setRecords — a run of those is not a lull.
        if (!readyRef.current) {
          clearTimeout(settleTimerRef.current);
          settleTimerRef.current = setTimeout(markReady, 180);
        }
        // Dedupe across reconnects (which replay history from the top). Claude
        // records carry a uuid; Codex records don't, so synthesize a stable key.
        const key = providerRef.current === 'codex' ? codexKey(rec) : rec.uuid;
        if (!key) return;
        if (seenUuidsRef.current.has(key)) return;
        seenUuidsRef.current.add(key);
        setRecords((prev) => [...prev, rec]);
      } else if (msg.type === 'error') {
        markReady();
        setBanner({ type: 'error', message: msg.message || 'Transcript error' });
      } else if (msg.type === 'end') {
        markReady();
        setBanner({ type: 'end', message: 'Transcript stream ended' });
      }
    };

    ws.onerror = () => {
      // Reconnection is handled in onclose.
    };

    ws.onclose = () => {
      if (!mountedRef.current) return;
      setConnected(false);
      wsRef.current = null;
      const attempt = reconnectAttemptRef.current;
      const delay = RECONNECT_DELAYS[Math.min(attempt, RECONNECT_DELAYS.length - 1)];
      reconnectAttemptRef.current = attempt + 1;
      reconnectTimeoutRef.current = setTimeout(() => {
        if (mountedRef.current) connect();
      }, delay);
    };
  }, [agentId, markReady]);

  useEffect(() => {
    mountedRef.current = true;
    connect();
    // Fallback: reveal even if the transcript is empty or the stream is slow.
    const fallback = setTimeout(markReady, 2500);
    return () => {
      mountedRef.current = false;
      clearTimeout(fallback);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [connect, markReady]);

  // Reveal already pinned to the newest message: scroll to the bottom BEFORE the
  // browser paints the revealed content (useLayoutEffect, not useEffect+rAF), so
  // the transcript never visibly scrolls past on open. Post-reveal growth from
  // async markdown/KaTeX/image reflow is caught by the ResizeObserver below.
  useLayoutEffect(() => {
    if (ready && atBottomRef.current) scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // Fetch the next older slice and prepend it. The server returns the last N lines;
  // records already shown are deduped, so only genuinely-older ones are prepended.
  const loadEarlier = useCallback(async () => {
    if (loadingEarlierRef.current || atStart) return;
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    const el = scrollRef.current;
    const prevH = el ? el.scrollHeight : 0;
    const prevTop = el ? el.scrollTop : 0;
    try {
      // Up to two fetches: when this one reaches the start of a session that had a
      // predecessor, fetch the predecessor's last page in the same click -- otherwise
      // the click shows only the divider, with nothing above it yet.
      const all = [];
      for (let pass = 0; pass < 2; pass++) {
        const nextLimit = historyLimitRef.current + CHAT_TAIL_CAP;
        const sess = earlierSessionRef.current;
        const res = await fetch(
          `/api/agents/${agentId}/transcript?tail=${nextLimit}${sess ? `&session=${encodeURIComponent(sess)}` : ''}`
        );
        if (!res.ok) break;
        const data = await res.json();
        historyLimitRef.current = nextLimit;
        const older = [];
        for (const rec of data.records || []) {
          const key = providerRef.current === 'codex' ? codexKey(rec) : rec && rec.uuid;
          if (!key || seenUuidsRef.current.has(key)) continue;
          seenUuidsRef.current.add(key);
          older.push(rec);
        }
        const reachedStart = data.atStart || older.length === 0;
        let crossed = false;
        // The start of this session is not the start of the conversation when the
        // agent cleared itself: carry on into the session before, behind a divider
        // marking where the context was cleared.
        if (reachedStart && data.previous && !seenUuidsRef.current.has(`session-divider-${data.previous}`)) {
          seenUuidsRef.current.add(`session-divider-${data.previous}`);
          older.unshift({ type: 'session_divider', uuid: `session-divider-${data.previous}`, sessionId: data.previous });
          earlierSessionRef.current = data.previous;
          historyLimitRef.current = 0;
          crossed = true;
        } else if (reachedStart) {
          setAtStart(true);
        }
        all.unshift(...older);
        if (!crossed) break;
      }
      if (all.length) {
        pendingPrependRef.current = { prevH, prevTop };
        setRecords((prev) => [...all, ...prev]);
      }
    } catch {
      /* leave the button for a retry */
    } finally {
      loadingEarlierRef.current = false;
      setLoadingEarlier(false);
    }
  }, [agentId, atStart]);

  // Preserve scroll position when older messages are prepended, so the view stays
  // put instead of jumping. Pre-paint (useLayoutEffect) so there's no visible shift.
  useLayoutEffect(() => {
    const pend = pendingPrependRef.current;
    const el = scrollRef.current;
    if (!pend || !el) return;
    el.scrollTop = pend.prevTop + (el.scrollHeight - pend.prevH);
    pendingPrependRef.current = null;
  }, [records]);

  // --- Auto-scroll ----------------------------------------------------------
  // The transcript streams in from the top (tail -n +1), so on open we want to
  // land at the newest message and then stick there. atBottomRef tracks whether
  // we should keep pinning to the bottom; a real user scroll-up turns it off.
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const prevTop = lastTopRef.current;
    lastTopRef.current = el.scrollTop;
    // Only a genuine user scroll UP (scrollTop moving toward 0, away from the
    // bottom) turns off sticking. Content growing below fires no scroll event,
    // and our own scroll-to-bottom only increases scrollTop — so the fast-stream
    // race that used to strand the view near the top can no longer disable it.
    if (dist < 80) {
      atBottomRef.current = true;
    } else if (el.scrollTop < prevTop - 2) {
      atBottomRef.current = false;
    }
  }, []);

  // Keep pinned to the bottom as content grows — including async reflow from
  // markdown/code/images that a records-change effect would miss. A programmatic
  // scroll leaves us at the bottom (so handleScroll keeps atBottomRef true);
  // once the user scrolls up, atBottomRef goes false and we stop following.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (atBottomRef.current) scrollToBottom();
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [scrollToBottom]);

  // --- Working / activity indicator ----------------------------------------
  // The pane monitor (agentStates) reports 'busy' while the agent produces
  // output — the reliable "is it working" signal even with no terminal attached.
  // pendingSent bridges the brief gap right after sending, before the monitor
  // catches up.
  const isBusy = agentStates?.[agentId] === 'busy';
  const activityLabel = useMemo(() => deriveActivity(records), [records]);
  const isWorking = isBusy || pendingSent;

  // Pin to the bottom as new records/indicators render — pre-paint, so a growing
  // transcript stays glued to the newest line with no visible scroll motion.
  useLayoutEffect(() => {
    if (atBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [records, isWorking, activityLabel, activePrompt, atStart, messagesOnly]);

  // Clear the transient "just sent" flag once the agent is observably working
  // or has produced a reply (covers fast turns the pane monitor may not catch).
  const assistantCount = useMemo(() => records.filter((r) => r.type === 'assistant').length, [records]);
  const prevAssistantRef = useRef(0);
  useEffect(() => {
    if (isBusy || assistantCount > prevAssistantRef.current) {
      setPendingSent(false);
    }
    prevAssistantRef.current = assistantCount;
  }, [isBusy, assistantCount]);

  // --- Sending --------------------------------------------------------------
  // Upload each picked/dropped file into the agent's working dir. Uses XHR (not fetch)
  // so large files show live progress instead of an indefinite spinner.
  const uploadFiles = useCallback((fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    setSendError(null);

    // Send one slice and resolve with the server's view of progress. XHR rather than
    // fetch purely for upload.onprogress, which fetch still cannot report.
    const putChunk = (file, id, slice, offset, uploadId) => new Promise((resolve, reject) => {
      const qs = new URLSearchParams({ name: file.name, offset: String(offset), total: String(file.size) });
      if (uploadId) qs.set('uploadId', uploadId);
      const xhr = new XMLHttpRequest();
      uploadXhrs.current.set(id, xhr);
      xhr.open('POST', `/api/agents/${encodeURIComponent(agentId)}/upload?${qs}`);
      // Send as opaque bytes. Left alone, the browser sets Content-Type from the
      // File, so dropping a .json file arrives as application/json -- which the
      // global express.json({limit:'4mb'}) claims before the route runs: the body is
      // consumed (zero bytes written) under 4MB, and 413'd above it.
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const loaded = offset + e.loaded;
        setAttachments((a) => a.map((x) => (
          x.id === id && x.status === 'uploading'
            ? { ...x, loaded, progress: Math.round((loaded / file.size) * 100), stalled: false }
            : x
        )));
      };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* non-JSON (a proxy error page) */ }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
        // 409 means our offset disagreed with the server's; it tells us the truth,
        // so treat it as progress rather than failure.
        if (xhr.status === 409 && typeof data.received === 'number') return resolve(data);
        const err = new Error(data.error || `Upload failed (${xhr.status})`);
        err.fatal = xhr.status === 413 || xhr.status === 400 || xhr.status === 403 || xhr.status === 404;
        reject(err);
      };
      xhr.onerror = () => reject(new Error('Network error during upload'));
      xhr.onabort = () => { const e = new Error('cancelled'); e.cancelled = true; reject(e); };
      xhr.send(slice);
    });

    for (const file of files) {
      const id = `${file.name}:${file.size}:${Math.random().toString(36).slice(2, 8)}`;
      setAttachments((a) => [...a, { id, name: file.name, size: file.size, status: 'uploading', progress: 0, loaded: 0, path: null }]);

      // Tens of MB over a home uplink is minutes of transfer, so "slow" is normal and
      // only silence is a problem. Without this the chip sits at a frozen percentage
      // and a dead upload looks exactly like a progressing one -- which is how a cut
      // 25MB .pptx presented: stuck mid-bar, no error, send button disabled.
      let lastLoaded = -1;
      let lastAt = Date.now();
      const watch = setInterval(() => {
        setAttachments((a) => a.map((x) => {
          if (x.id !== id || x.status !== 'uploading') return x;
          if (x.loaded !== lastLoaded) { lastLoaded = x.loaded; lastAt = Date.now(); return x; }
          return Date.now() - lastAt > UPLOAD_STALL_MS ? { ...x, stalled: true } : x;
        }));
      }, 2000);

      (async () => {
        let offset = 0;
        let uploadId = null;
        let attempts = 0;
        try {
          while (offset < file.size) {
            const slice = file.slice(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, file.size));
            let data;
            try {
              data = await putChunk(file, id, slice, offset, uploadId);
              attempts = 0;
            } catch (err) {
              if (err.cancelled) return;                       // chip was removed
              if (err.fatal || ++attempts > UPLOAD_RETRIES) throw err;
              // Retry the same offset. The server is append-only and refuses an
              // out-of-order chunk, so a chunk that half-landed before the drop
              // comes back as a 409 carrying the real byte count, and the next
              // pass continues from there -- no duplicated or skipped bytes.
              setAttachments((a) => a.map((x) => (
                x.id === id ? { ...x, status: 'uploading', stalled: false, retrying: attempts } : x
              )));
              await new Promise((r) => setTimeout(r, 1000 * attempts));
              continue;
            }
            if (data.uploadId) uploadId = data.uploadId;
            offset = typeof data.received === 'number' ? data.received : offset + slice.size;
            if (data.complete) {
              setAttachments((a) => a.map((x) => (
                x.id === id
                  ? { ...x, status: 'done', name: data.name || x.name, path: data.path, progress: 100, loaded: file.size, stalled: false, retrying: 0 }
                  : x
              )));
              return;
            }
          }
          // Ran out of file without a `complete` flag: the server disagrees about the
          // size. Surface it rather than handing the agent a path to a short file.
          setAttachments((a) => a.map((x) => (
            x.id === id ? { ...x, status: 'error', error: 'Upload ended early — the server received fewer bytes than the file holds' } : x
          )));
        } catch (err) {
          setAttachments((a) => a.map((x) => (
            x.id === id ? { ...x, status: 'error', error: err.message || 'Upload failed' } : x
          )));
        } finally {
          clearInterval(watch);
          uploadXhrs.current.delete(id);
        }
      })();
    }
  }, [agentId]);

  const removeAttachment = useCallback((id) => {
    // Dismissing an in-flight chip has to cancel the request too, or the bytes keep
    // climbing the uplink -- and land in the agent's uploads/ dir -- after the user
    // has visibly removed it.
    const xhr = uploadXhrs.current.get(id);
    if (xhr) { uploadXhrs.current.delete(id); try { xhr.abort(); } catch { /* already done */ } }
    setAttachments((a) => a.filter((x) => x.id !== id));
  }, []);

  const handleSend = useCallback(async () => {
    const text = input.trim();
    const ready = attachments.filter((a) => a.status === 'done' && a.path);
    const uploading = attachments.some((a) => a.status === 'uploading');
    if (sending || uploading) return;
    if (!text && ready.length === 0) return;
    setSending(true);
    setSendError(null);
    // Reference each uploaded file by its working-dir path so the agent can open it.
    // Claude auto-reads @-mentioned files; Codex just needs the path.
    const ref = (p) => (provider === 'codex' ? p : `@${p}`);
    let composed = text;
    if (ready.length) {
      const list = ready.map((a) => ref(a.path)).join('\n');
      composed = composed ? `${composed}\n\nAttached file(s):\n${list}` : `Attached file(s):\n${list}`;
    }
    try {
      // `delivered:false` means the paste never reached the agent's input box (the
      // TUI can swallow one while it is reinitialising — seen right after a /model
      // switch re-renders the app). Keep the text rather than clearing it: a long
      // message silently vanishing is the worst outcome here.
      const res = await sendAgentInput(agentId, composed);
      if (res && res.delivered === false) {
        setSendError(
          blockingPromptRef.current
            ? `Not delivered — the agent is showing ${blockingPromptRef.current} above. Answer that first; your text is still here.`
            : 'Not delivered — the agent\u2019s UI did not take the message. Your text is still here; try again.'
        );
        return;
      }
      setInput('');
      setAttachments([]);
      setPendingSent(true);
    } catch (err) {
      setSendError(err.message || 'Failed to send');
    } finally {
      setSending(false);
    }
  }, [input, attachments, sending, sendAgentInput, agentId, provider]);

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  // Auto-size the composer to fit its content (up to a max, then it scrolls).
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // scrollHeight excludes the border and the box is border-box, so height =
    // scrollHeight alone was 2px short and the field scrolled, clipping its top line.
    const border = el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(el.scrollHeight + border, 160)}px`;
  }, [input]);

  const onAnswerQuestion = useCallback(
    (choice) => {
      return answerAgentQuestion(agentId, choice).catch((e) =>
        setSendError(e.message || 'Failed to answer')
      );
    },
    [answerAgentQuestion, agentId]
  );

  // The pasted OAuth code goes in over the same tmux paste path as a chat message,
  // which is what the widget's "Paste code here" field is waiting on.
  const onSubmitLoginCode = useCallback(
    async (code) => {
      try {
        await sendAgentInput(agentId, code);
      } catch (err) {
        console.error('Failed to submit login code:', err);
      }
    },
    [sendAgentInput, agentId]
  );

  // Press keys in the agent's pane (arrow-driven widgets like the /effort slider).
  const onPressKeys = useCallback(
    async (keys) => {
      try {
        const res = await fetch(`/api/agents/${agentId}/keys`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys }),
        });
        if (!res.ok) throw new Error((await res.json()).error || 'Failed');
      } catch (err) {
        console.error('Failed to send keys:', err);
      }
    },
    [agentId]
  );

  // Kick off /login from chat, so being signed out never sends the user to tmux.
  const onStartLogin = useCallback(async () => {
    try {
      await sendAgentInput(agentId, '/login');
    } catch (err) {
      console.error('Failed to start login:', err);
    }
  }, [sendAgentInput, agentId]);

  // Poll the live pane for an active interactive prompt (which isn't in the
  // transcript until answered) so we can render it with clickable options.
  useEffect(() => {
    if (!agentId) return undefined;
    let cancelled = false;
    let timer;
    const poll = async () => {
      try {
        const text = await getAgentPane(agentId);
        if (!cancelled) {
          // Precedence matters. The OAuth widget also ends in "Esc to cancel" — the
          // footer the select parser keys on — so it must win. But a plain select
          // must in turn beat the "signed out" status: /login opens a *method*
          // chooser (1 Claude account / 2 Console / 3 third-party) while the
          // "Login expired" line is still on screen, and treating that as "signed
          // out" hid the very menu the button had just opened.
          const login = parseLoginPrompt(text);
          const model = parseModelPrompt(text);
          const effort = parseEffortPrompt(text);
          const select = parseActivePrompt(text);
          setPaneModel(parsePaneModel(text, providerRef.current));
          // The model picker is a numbered list, so the generic select parser matches
          // it too — it has to be checked first or it never gets its own card.
          setModelPrompt(model);
          setEffortPrompt(model ? null : effort);
          if (model) {
            setLoginPrompt(null);
            setActivePrompt(null);
          } else if (effort) {
            // The effort slider's footer ("Esc to cancel") also trips the select
            // parser, but it has no numbered options — keep both cards off.
            setLoginPrompt(null);
            setActivePrompt(null);
          } else if (login && (login.stage === 'prompt' || login.stage === 'done')) {
            setLoginPrompt(login);
            setActivePrompt(null);
          } else if (select) {
            setLoginPrompt(null);
            setActivePrompt(select);
          } else {
            setLoginPrompt(login);
            setActivePrompt(null);
          }
        }
      } catch {
        /* ignore */
      }
      if (!cancelled) timer = setTimeout(poll, 2500);
    };
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [agentId, getAgentPane]);

  /**
   * What model this agent is actually on, for the title bar. Two sources, and which
   * one leads differs by provider:
   *  - Claude stamps `message.model` on every assistant record, so the transcript is
   *    authoritative for what ran; its banner scrolls away in a long session.
   *  - Codex only writes `turn_context` per TURN, so after a /model switch the
   *    transcript is stale until the next turn — but its status line above the
   *    composer updates immediately, so the pane leads and the transcript backs it up.
   */
  const modelInfo = useMemo(() => {
    let fromRecords = null;
    if (provider === 'codex') {
      for (let i = records.length - 1; i >= 0 && !fromRecords; i--) {
        const p = records[i] && records[i].payload;
        if (p && p.model) fromRecords = { model: p.model, effort: p.effort || null };
      }
      const info = paneModel || fromRecords;
      return info ? { ...info, provider } : null;
    }
    // Scan back for whichever came LAST: an assistant turn (which stamps the model it
    // ran on) or a /model switch. Claude writes the switch into the transcript right
    // away, but message.model only catches up on the NEXT turn — so without this the
    // header kept showing the old model until the agent happened to reply again.
    for (let i = records.length - 1; i >= 0 && !fromRecords; i--) {
      const rec = records[i];
      const switched = MODEL_SET_RE.exec(recordPlainText(rec));
      if (switched) { fromRecords = { model: switched[1].trim(), effort: null }; break; }
      const m = friendlyModel(rec && rec.message && rec.message.model);
      if (m) { fromRecords = { model: m, effort: null }; break; }
    }
    const info = fromRecords || paneModel;
    return info ? { ...info, provider } : null;
  }, [records, paneModel, provider]);

  useEffect(() => {
    if (!onMeta) return undefined;
    onMeta(modelInfo);
    return () => onMeta(null);
  }, [onMeta, modelInfo]);

  // While the agent's TUI holds a widget open, it is not reading its composer: a
  // pasted message lands nowhere and comes back undelivered. That is correct but
  // opaque — "it wouldn't take my message" — so name the reason in both places.
  const blockingPrompt =
    (modelPrompt && 'a model picker') ||
    (effortPrompt && 'an effort slider') ||
    (loginPrompt && loginPrompt.stage === 'done' && 'a confirmation') ||
    (loginPrompt && loginPrompt.stage === 'prompt' && 'the sign-in form') ||
    (activePrompt && 'a prompt') ||
    null;

  blockingPromptRef.current = blockingPrompt;

  const renderedRecords = useMemo(() => {
    // Map each answered tool_use_id -> its result text (Claude AskUserQuestion).
    const results = {};
    if (provider !== 'codex') {
      records.forEach((rec) => {
        const c = rec.message?.content;
        if (Array.isArray(c)) {
          c.forEach((b) => {
            if (b && b.type === 'tool_result' && b.tool_use_id) {
              results[b.tool_use_id] = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
            }
          });
        }
      });
    }
    // Texts already shown via event_msg, so the response_item fallback above can
    // avoid double-rendering them in a transcript that spans both formats.
    // SendUserFile's result is bookkeeping ("1 file delivered to user … file_uuid: …")
    // and says nothing the attachment card above it doesn't already show.
    const sentFileIds = new Set();
    if (provider !== 'codex') {
      records.forEach((rec) => {
        const c = rec.message?.content;
        if (Array.isArray(c)) {
          c.forEach((b) => {
            if (b && b.type === 'tool_use' && b.name === 'SendUserFile' && b.id) sentFileIds.add(b.id);
          });
        }
      });
    }
    const codexEventTexts = new Set();
    if (provider === 'codex') {
      records.forEach((rec) => {
        const p = rec && rec.payload;
        if (rec && rec.type === 'event_msg' && p && (p.type === 'user_message' || p.type === 'agent_message') && p.message) {
          codexEventTexts.add(String(p.message).trim());
        }
      });
    }
    // Rebuilt every pass, and populated AS the records are rendered rather than up
    // front: the first occurrence must render normally and only later copies
    // collapse, which requires render order, not a precomputed tally.
    const seenUserTexts = new Set();
    const seenPills = new Set();
    const ctx = {
      onImage: setLightbox, onAnswer: onAnswerQuestion, results, codexEventTexts, sentFileIds, seenUserTexts, seenPills,
    };
    const partsOf = provider === 'codex' ? codexPart : claudeParts;

    const out = [];
    let buf = [];
    let bufCount = 0;
    let lastTs = null;
    const flushTools = () => {
      if (buf.length) {
        out.push(<CollapsedToolGroup key={`tg-${out.length}`} count={bufCount}>{buf}</CollapsedToolGroup>);
        buf = [];
        bufCount = 0;
      }
    };
    records.forEach((rec, idx) => {
      if (!rec || typeof rec !== 'object') return;
      const pt = partsOf(rec, ctx);
      if (!pt.message && !pt.tool) return;
      const rkey = rec.uuid || (rec.payload ? codexKey(rec) : idx);
      const dim = rec.isSidechain ? 'opacity-70' : '';
      // Mark the first message in view, and any real gap after it. flushTools first so
      // the marker lands between groups rather than inside a collapsed one.
      const ts = recordTimeMs(rec);
      if (ts && (lastTs === null || ts - lastTs > TIME_GAP_MS)) {
        flushTools();
        out.push(<TimeSeparator key={`ts-${rkey}`} ms={ts} />);
      }
      // Only advance on forward movement: transcripts are not strictly ordered
      // (sidechains, tool results written late), and going backwards would make every
      // later record look like a fresh gap.
      if (ts && (lastTs === null || ts > lastTs)) lastTs = ts;
      // Before either branch, so a published link shows in both views.
      const art = artifactPartOf(rec);
      if (art) { flushTools(); out.push(<div key={`a-${rkey}`} className={dim}>{art}</div>); }
      if (messagesOnly) {
        // Collapse a run of tool activity into one clickable marker between messages —
        // except anything visual, which is shown inline instead of being swept into the
        // marker (and is not counted in it, so it isn't also hidden behind the click).
        if (pt.message) { flushTools(); out.push(<div key={`m-${rkey}`} className={dim}>{pt.message}</div>); }
        const visual = visualPartOf(rec, ctx);
        if (visual) { flushTools(); out.push(<div key={`v-${rkey}`} className={dim}>{visual}</div>); }
        else if (pt.tool) { buf.push(<div key={`t-${rkey}`} className={dim}>{pt.tool}</div>); bufCount += pt.toolCount || 0; }
      } else {
        if (pt.message) out.push(<div key={`m-${rkey}`} className={dim}>{pt.message}</div>);
        if (pt.tool) out.push(<div key={`t-${rkey}`} className={dim}>{pt.tool}</div>);
      }
    });
    if (messagesOnly) flushTools();
    return out;
  }, [records, onAnswerQuestion, provider, messagesOnly]);

  return (
    <ChatAgentContext.Provider value={chatCtx}>
    <div ref={outerRef} className="relative h-full w-full flex bg-gray-900">
      <div className="relative flex-1 min-w-0 flex flex-col bg-gray-900">
      {/* Filter toggle: hide all tool activity, show only the conversation. On a
          phone it lives in the panel header's badge row (portalled into headerSlot):
          floating at top-right it sat on top of the first lines of every message. */}
      {(() => {
        const toggleMessagesOnly = () =>
          setMessagesOnly((v) => {
            const nv = !v;
            try { localStorage.setItem('maestro-chat-messages-only', nv ? '1' : '0'); } catch { /* ignore */ }
            return nv;
          });
        const inHeader = !!headerSlot && !isDesktop;
        const pill = (
          <button
            type="button"
            onClick={toggleMessagesOnly}
            aria-pressed={messagesOnly}
            title={messagesOnly ? 'Show tool calls' : 'Hide tool calls — show only messages'}
            className={`${inHeader
              ? 'min-h-[36px] px-2 text-xs whitespace-nowrap'
              : 'absolute top-2 right-2 z-20 px-2 py-0.5 text-[11px] shadow-sm'
            } flex items-center gap-1 rounded-full border transition-colors ${
              messagesOnly
                ? 'border-blue-500/60 bg-blue-600/40 text-blue-100'
                : 'border-gray-700 bg-gray-800/85 text-gray-400 hover:text-gray-200'
            }`}
          >
            {/* In the header the label is short and iconless so the pill fits on the
                badge row instead of wrapping it onto a third line. */}
            {!inHeader && (
              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
              </svg>
            )}
            {inHeader ? 'Msgs only' : 'Messages only'}
          </button>
        );
        return inHeader ? createPortal(pill, headerSlot) : pill;
      })()}
        {/* Messages. The whole conversation is a drop target, not just the send
            box: that was a ~40px strip at the bottom, so dropping onto the
            conversation -- where the cursor naturally goes, and 95% of the panel --
            did nothing at all, and Chrome just opened the file instead. It read as
            "large files will not upload"; size was never involved. */}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          onDragOver={(e) => { e.preventDefault(); if (!dragging) setDragging(true); }}
          onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer && e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files);
          }}
          className={`relative flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden ${
            dragging ? 'bg-blue-500/5 ring-1 ring-inset ring-blue-500/40' : ''
          }`}
          >
        {!ready && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-gray-900 text-sm text-gray-500">
            Loading conversation…
          </div>
        )}
        <div ref={contentRef} className={`px-3 py-3 space-y-2 min-h-full ${ready ? '' : 'invisible'}`}>
          {renderedRecords.length === 0 && !isWorking && !activePrompt && !loginPrompt && !effortPrompt && !modelPrompt ? (
            <div className="h-full flex items-center justify-center text-center text-sm text-gray-500 px-4">
              {connected
                ? 'No messages yet. Send something below to get started.'
                : 'Connecting to transcript…'}
            </div>
          ) : (
            <>
              {!atStart && renderedRecords.length > 0 && (
                <div className="flex justify-center pb-1">
                  <button
                    type="button"
                    onClick={loadEarlier}
                    disabled={loadingEarlier}
                    className="text-xs text-gray-400 hover:text-gray-200 border border-gray-700 rounded-full px-3 py-1 disabled:opacity-50 transition-colors"
                  >
                    {loadingEarlier ? 'Loading earlier…' : 'Load earlier messages'}
                  </button>
                </div>
              )}
              {renderedRecords}
              {modelPrompt ? (
                <ModelPromptCard
                  prompt={modelPrompt}
                  onAnswer={onAnswerQuestion}
                  onPressKeys={onPressKeys}
                  provider={provider}
                />
              ) : effortPrompt ? (
                <EffortPromptCard prompt={effortPrompt} onPressKeys={onPressKeys} />
              ) : loginPrompt ? (
                <LoginPromptCard
                  prompt={loginPrompt}
                  onSubmitCode={onSubmitLoginCode}
                  onStartLogin={onStartLogin}
                  onPressKeys={onPressKeys}
                />
              ) : activePrompt ? (
                <ActivePromptCard prompt={activePrompt} onAnswer={onAnswerQuestion} onPressKeys={onPressKeys} onTypeAnswer={onSubmitLoginCode} />
              ) : (
                isWorking && <WorkingIndicator label={activityLabel} />
              )}
            </>
          )}
        </div>
      </div>

      {/* Status / banner */}
      {(banner || !connected) && (
        <div
          className={`flex-shrink-0 px-3 py-1 text-xs border-t border-gray-700 ${
            banner?.type === 'error'
              ? 'bg-red-900/30 text-red-300'
              : 'bg-gray-800 text-gray-400'
          }`}
        >
          {banner ? banner.message : 'Reconnecting…'}
        </div>
      )}

      {/* Send box */}
      <div
        className={`flex-shrink-0 border-t bg-gray-800 p-2 transition-colors ${dragging ? 'border-blue-500 bg-blue-500/5' : 'border-gray-700'}`}
        onDragOver={(e) => { e.preventDefault(); if (!dragging) setDragging(true); }}
        onDragLeave={(e) => { e.preventDefault(); if (e.currentTarget === e.target) setDragging(false); }}
        onDrop={(e) => { e.preventDefault(); setDragging(false); if (e.dataTransfer && e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files); }}
      >
        {sendError && <div className="text-xs text-red-400 mb-1">{sendError}</div>}
        {!sendError && blockingPrompt && (
          <div className="text-xs text-amber-400/80 mb-1">
            The agent is showing {blockingPrompt} above — it won't read a message until that's answered.
          </div>
        )}
        {/* The reason also lives in the chip's title, but a tooltip does not exist on a
            phone: a failed upload there was just a red chip with no explanation. */}
        {attachments.some((a) => a.status === 'error') && (
          <div className="text-xs text-red-400 mb-1 space-y-0.5">
            {attachments.filter((a) => a.status === 'error').map((a) => (
              <div key={a.id} className="break-words">{a.name}: {a.error}</div>
            ))}
          </div>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-1.5">
            {attachments.map((a) => (
              <span
                key={a.id}
                title={a.status === 'error' ? a.error : a.stalled ? 'No data has moved for a while — the connection may have dropped' : (a.path || a.name)}
                className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs border ${
                  a.status === 'error'
                    ? 'border-red-500/50 bg-red-500/10 text-red-300'
                    : a.stalled
                      ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                      : 'border-gray-600 bg-gray-900 text-gray-300'
                }`}
              >
                {a.status === 'uploading' ? (
                  <svg className="w-3 h-3 animate-spin flex-shrink-0" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
                  </svg>
                ) : a.status === 'error' ? (
                  <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" /></svg>
                ) : (
                  <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" /></svg>
                )}
                <span className="max-w-[160px] truncate">{a.name}</span>
                {a.status === 'uploading' && typeof a.progress === 'number' && (
                  <span className={`tabular-nums ${a.stalled ? 'text-amber-300' : 'text-gray-500'}`}>
                    {a.progress}%
                    {/* Bytes alongside the percentage: on a multi-minute upload the
                        percentage barely moves, and seeing MB climb is the only way
                        to tell it is alive. */}
                    {a.size > 4 * 1024 * 1024 && (
                      <> · {(a.loaded / 1048576).toFixed(1)}/{(a.size / 1048576).toFixed(0)} MB</>
                    )}
                    {a.retrying ? ` · retry ${a.retrying}` : a.stalled ? ' · stalled' : ''}
                  </span>
                )}
                <button type="button" onClick={() => removeAttachment(a.id)} className="text-gray-500 hover:text-gray-200" title="Remove">
                  <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-end gap-1.5 md:gap-2 w-full min-w-0">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => { uploadFiles(e.target.files); e.target.value = ''; }}
          />
          {/* Phones: side by side while the field is empty, so the composer is one line;
              once there is text to wrap they stack and give the field the width. md+: "contents" dissolves the column, leaving
              attach, mic, field, Send in one row exactly as before. */}
          <div className={`flex ${input.length > 24 ? 'flex-col roomy:flex-row' : ''} flex-shrink-0 self-end md:contents`}>
          <button
            type="button"
            onClick={() => fileInputRef.current && fileInputRef.current.click()}
            title="Attach files"
            aria-label="Attach files"
            className="flex-shrink-0 self-end w-10 h-11 md:w-auto md:h-auto flex items-center justify-center md:p-2 text-gray-400 hover:text-gray-200 hover:bg-gray-700 rounded transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" /></svg>
          </button>
          <VoiceButton value={input} onChange={setInput} inputRef={textareaRef} disabled={sending} />
          </div>
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={isDesktop ? 'Message the agent…  (Enter to send, Shift+Enter for newline)' : 'Message…'}
            rows={1}
            className="flex-1 min-w-0 min-h-[44px] md:min-h-[38px] max-h-40 overflow-y-auto resize-none rounded bg-gray-900 border border-gray-600 px-3 py-2 text-base md:text-sm text-gray-100 placeholder-gray-500 focus:outline-none focus:border-blue-500"
          />
          <button
            type="button"
            onClick={handleSend}
            disabled={sending || attachments.some((a) => a.status === 'uploading') || (!input.trim() && !attachments.some((a) => a.status === 'done'))}
            aria-label="Send"
            title="Send"
            className="flex-shrink-0 flex items-center justify-center w-11 h-11 md:w-auto md:h-auto px-0 md:px-4 py-0 md:py-2 text-sm font-medium rounded bg-blue-600 text-white hover:bg-blue-500 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {/* Phones: a 44px arrow, which leaves the text field ~30px more than the word did. */}
            {sending ? '…' : isDesktop ? 'Send' : (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            )}
          </button>
        </div>
      </div>
      </div>{/* end chat column */}

      {/* Desktop: the file viewer docks as a resizable side panel next to the chat */}
      {fileViewerPath && isDesktop && (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            title="Drag to resize"
            onMouseDown={startFileResize}
            className="w-2 flex-shrink-0 bg-gray-700 hover:bg-primary-500 cursor-col-resize transition-colors flex items-center justify-center group"
          >
            <div className="w-1 h-8 bg-gray-600 group-hover:bg-primary-400 rounded-full transition-colors" />
          </div>
          <div className="h-full flex-shrink-0 min-w-0" style={{ width: filePanelWidth }}>
            <FileViewer variant="panel" agentId={agentId} path={fileViewerPath} onClose={() => setFileViewerPath(null)} />
          </div>
        </>
      )}

      {/* Full-size image viewer (data: URLs can't open in a new tab, so overlay) */}
      {lightbox && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4"
          onClick={() => setLightbox(null)}
        >
          <img
            src={lightbox}
            alt="full size"
            className="max-w-full max-h-full object-contain rounded shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
          <button
            type="button"
            onClick={() => setLightbox(null)}
            title="Close"
            className="absolute top-3 right-3 p-2 text-white/70 hover:text-white"
          >
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      {/* Mobile: the file viewer is a modal overlay (not enough room to dock) */}
      {fileViewerPath && !isDesktop && (
        <FileViewer variant="modal" agentId={agentId} path={fileViewerPath} onClose={() => setFileViewerPath(null)} />
      )}
    </div>
    </ChatAgentContext.Provider>
  );
}

export default ChatView;
