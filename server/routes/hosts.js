import { Router } from 'express';
import { resetHostBackoff } from '../services/agentMonitor.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { agentTokenOk } from '../middleware/agentIdentity.js';
import { getHosts, getHost, createHost, updateHost, deleteHost, countAgentsOnHost } from '../services/db.js';
import { testHost, isAbsolutePath } from '../services/hosts.js';
import { receiveUpload } from '../services/upload.js';
import { allHostStats } from '../services/hostStats.js';

const router = Router();

// Apply auth middleware to all routes
// Sending a file to a host is the one route here that a COMMAND LINE needs, and a
// CLI has no browser session. So it is mounted ahead of requireAuth and accepts the
// shared agent token instead -- the same token the agent CLIs already carry at
// ~/.maestro/agent-token. A session still works, so the dashboard is unaffected.
router.post('/:id/upload', async (req, res) => {
  if (agentTokenOk(req)) return hostUpload(req, res);
  return requireAuth(req, res, () => hostUpload(req, res));
});

// The list is readable with the token too, because a CLI has to turn a host NAME
// into an id before it can upload, and making it guess ids would be worse. Read-only
// and no more revealing than the agent API the same token already unlocks.
router.get('/', (req, res, next) => {
  if (agentTokenOk(req)) return res.json(getHosts());
  return next();
});

router.use(requireAuth);

const NAME_RE = /^[\w .-]{1,64}$/;
const SSH_TARGET_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/;
// A default root must be an absolute path so mkdir/cd never fall back to $HOME
// (C:/Users/x or C:\Users\x on a Windows host).
const isValidRoot = (p) => isAbsolutePath(p);
const OS_VALUES = new Set(['posix', 'windows']);

// List hosts
router.get('/', (req, res) => {
  try {
    res.json(getHosts());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// CPU, memory, disk, GPU, uptime for every host (Hosts tab polls this while open).
// Cached a few seconds server-side: each measurement samples CPU for a second.
router.get('/stats', async (req, res) => {
  try {
    res.json(await allHostStats());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add a remote host (admin only)
router.post('/', requireAdmin, (req, res) => {
  try {
    const { name, sshTarget, pathPrefix, defaultRoot, os } = req.body;
    if (os !== undefined && !OS_VALUES.has(os)) {
      return res.status(400).json({ error: 'os must be "posix" or "windows"' });
    }
    if (!name || !NAME_RE.test(name)) {
      return res.status(400).json({ error: 'Valid host name required (1-64 chars: letters, numbers, spaces, . _ -)' });
    }
    if (!sshTarget || !SSH_TARGET_RE.test(sshTarget)) {
      return res.status(400).json({ error: 'Valid SSH target required (user@hostname)' });
    }
    if (defaultRoot && !isValidRoot(defaultRoot)) {
      return res.status(400).json({ error: 'Default directory must be an absolute path (/... or C:/...)' });
    }
    const host = createHost(name, sshTarget, pathPrefix || null, defaultRoot || null, os || 'posix');
    res.status(201).json(host);
  } catch (err) {
    if (err.message && err.message.includes('UNIQUE')) {
      return res.status(400).json({ error: 'A host with that name already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Update host metadata: default root dir + PATH prefix + name (admin only)
router.patch('/:id', requireAdmin, (req, res) => {
  try {
    const host = getHost(req.params.id);
    if (!host) {
      return res.status(404).json({ error: 'Host not found' });
    }
    const { name, pathPrefix, defaultRoot, os } = req.body;
    if (os !== undefined && !OS_VALUES.has(os)) {
      return res.status(400).json({ error: 'os must be "posix" or "windows"' });
    }
    if (os === 'windows' && !host.ssh_target) {
      return res.status(400).json({ error: 'The local host cannot be Windows' });
    }
    if (name !== undefined && !NAME_RE.test(name)) {
      return res.status(400).json({ error: 'Valid host name required (1-64 chars: letters, numbers, spaces, . _ -)' });
    }
    if (defaultRoot !== undefined && defaultRoot && !isValidRoot(defaultRoot)) {
      return res.status(400).json({ error: 'Default directory must be an absolute path (/... or C:/...)' });
    }
    const updated = updateHost(host.id, { name, pathPrefix, defaultRoot, os });
    res.json(updated);
  } catch (err) {
    if (err.message && err.message.includes('UNIQUE')) {
      return res.status(400).json({ error: 'A host with that name already exists' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Delete a host (admin only; not the local host, not one with agents)
router.delete('/:id', requireAdmin, (req, res) => {
  try {
    const host = getHost(req.params.id);
    if (!host) {
      return res.status(404).json({ error: 'Host not found' });
    }
    if (!host.ssh_target) {
      return res.status(400).json({ error: 'Cannot delete the local host' });
    }
    const agentCount = countAgentsOnHost(host.id);
    if (agentCount > 0) {
      return res.status(400).json({ error: `Host has ${agentCount} agent(s); reassign or delete them first` });
    }
    deleteHost(host.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Test connectivity (runs `tmux -V` on the host, persists status)
// Send a file to a host, landing in <default_root>/inbox.
//
// This is the "send files to Maestro" path, and oracle being a host is what makes
// it one mechanism rather than two: an upload to the local host lands on the
// machine Maestro runs on. Same resumable chunking as the chat attachment route
// (services/upload.js) -- which matters because the dashboard is reached through a
// Cloudflare tunnel that kills any request whose origin has not answered in ~100s.
//
// `inbox` rather than `uploads`: a file sent to a MACHINE is a different thing from
// an attachment on an agent's conversation, and sharing the directory name would
// make the two indistinguishable on disk.
async function hostUpload(req, res) {
  try {
    const host = getHost(req.params.id);
    if (!host) return res.status(404).json({ error: 'Host not found' });

    // The local host has no default_root (nothing set it), so fall back to the
    // server's own home -- an absolute path either way, never a relative one.
    const base = (host.default_root && host.default_root.trim())
      || process.env.MAESTRO_HOST_INBOX
      || `${process.env.HOME || '/home/dave'}`;
    if (!base.startsWith('/')) {
      return res.status(400).json({ error: `Host ${host.name} has no absolute default root to upload into` });
    }

    await receiveUpload(req, res, {
      host: host.ssh_target ? host : null,
      baseDir: base,
      subdir: 'inbox',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

router.post('/:id/test', async (req, res) => {
  try {
    const host = getHost(req.params.id);
    if (!host) {
      return res.status(404).json({ error: 'Host not found' });
    }
    resetHostBackoff(host.id);
    const result = await testHost(host);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
