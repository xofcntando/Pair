/**
 * Ladybug Cloud — Session generator (pairing code / QR)
 *
 * Spawns the worker against the installed bot directory, tracks job state in
 * memory, and hands back a finished `Ladybug!<base64-gzip>` session id.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const BOT_DIR = process.env.BOT_DIR || path.join(__dirname, '..');
const WORKER = path.join(__dirname, 'sessiongen-worker.js');
const JOB_TTL = 5 * 60 * 1000; // keep finished jobs for 5 minutes
const MAX_JOBS = 40;
const DEFAULT_PAIRING_CODE = 'MRNTANDO'; // always used unless PAIRING_CODE env overrides
const MAX_ACTIVE = Number(process.env.MAX_ACTIVE_JOBS) || 5; // concurrent pairing processes
const PAIR_TIMEOUT = 6 * 60 * 1000; // worker itself gives up at 5 min // kill stuck pairing attempts

const jobs = new Map();

function prune() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL && job.status !== 'pending' && job.status !== 'code') {
      cleanup(id);
    }
  }
  if (jobs.size > MAX_JOBS) {
    const oldest = [...jobs.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    if (oldest) cleanup(oldest[0]);
  }
}

function cleanup(id) {
  const job = jobs.get(id);
  if (!job) return;
  try {
    if (job.proc && !job.proc.killed) job.proc.kill('SIGKILL');
  } catch (_) {}
  try {
    fs.rmSync(job.authDir, { recursive: true, force: true });
  } catch (_) {}
  jobs.delete(id);
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status, // pending | code | ready | error
    code: job.code || null,
    qr: job.qr || null,
    phone: job.phone,
    sessionId: job.sessionId || null,
    me: job.me || null,
    message: job.message || '',
    createdAt: job.createdAt,
  };
}

function start(phoneRaw, opts = {}) {
  prune();

  const phone = String(phoneRaw || '').replace(/[^0-9]/g, '');
  if (phone.length < 7) {
    const err = new Error('Enter a valid phone number with country code (digits only).');
    err.status = 400;
    throw err;
  }

  if (activeCount() >= MAX_ACTIVE) {
    const err = new Error('Server is busy with other pairings. Please try again in a minute.');
    err.status = 503;
    throw err;
  }

  const baileysPath = path.join(BOT_DIR, 'node_modules', '@whiskeysockets', 'baileys');
  if (!fs.existsSync(baileysPath)) {
    const err = new Error('Baileys is not installed. Run "npm install" on the server and restart.');
    err.status = 409;
    throw err;
  }

  const id = crypto.randomBytes(8).toString('hex');
  const authDir = path.join(os.tmpdir(), `ladybug_pair_${id}`);

  const job = {
    id,
    phone,
    status: 'pending',
    code: null,
    qr: null,
    sessionId: null,
    me: null,
    message: 'Starting WhatsApp pairing...',
    createdAt: Date.now(),
    authDir,
    proc: null,
    buffer: '',
  };
  jobs.set(id, job);

  // opts.pairingCode: a per-job branded code (Parental Guide / BizGuard use their own).
  // Anything else lets WhatsApp generate a random code; a fixed PAIRING_CODE env is only
  // honoured when it is exactly 8 letters/digits ("random" means WhatsApp's own code).
  const rawPair = opts.pairingCode != null ? String(opts.pairingCode) : String(process.env.PAIRING_CODE || DEFAULT_PAIRING_CODE);
  const normPair = rawPair.trim().toUpperCase();
  const pairingCode = normPair && normPair !== 'RANDOM' && /^[A-Z0-9]{8}$/.test(normPair) ? normPair : 'random';

  const proc = spawn(process.execPath, [WORKER, phone, authDir, BOT_DIR], {
    cwd: BOT_DIR,
    env: { ...process.env, NODE_ENV: 'production', PAIRING_CODE: pairingCode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  job.proc = proc;

  const timer = setTimeout(() => {
    if (job.status === 'pending' || job.status === 'code') {
      job.status = 'error';
      job.message = 'Pairing timed out. Please try again.';
      try { proc.kill('SIGKILL'); } catch (_) {}
    }
  }, PAIR_TIMEOUT);
  timer.unref();

  const handle = (chunk) => {
    job.buffer += chunk.toString();
    const lines = job.buffer.split('\n');
    job.buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('@@')) continue;
      let msg;
      try {
        msg = JSON.parse(line.slice(2));
      } catch (_) {
        continue;
      }
      if (job.status === 'ready') continue; // a finished session is final, never downgrade it
      if (msg.type === 'code') {
        job.status = 'code';
        job.code = msg.code;
        job.message = 'Enter this code in WhatsApp → Linked devices.';
      } else if (msg.type === 'qr') {
        job.qr = msg.qr;
      } else if (msg.type === 'ready') {
        job.status = 'ready';
        job.sessionId = msg.sessionId;
        job.me = msg.me;
        job.message = 'Session generated successfully.';
      } else if (msg.type === 'retry') {
        job.message = msg.message || job.message;
      } else if (msg.type === 'error') {
        job.status = 'error';
        job.message = msg.message || 'Pairing failed.';
      }
    }
  };

  proc.stdout.on('data', handle);
  proc.stderr.on('data', (d) => {
    const text = d.toString();
    // Baileys logs noise to stderr; only surface real failures
    if (/error|invalid|fail/i.test(text) && job.status === 'pending') {
      job.message = text.trim().split('\n')[0].slice(0, 200);
    }
  });

  proc.on('close', (codeNum) => {
    clearTimeout(timer);
    handle('\n'); // flush any unterminated last line (e.g. the session ID)
    if (job.status === 'pending' || job.status === 'code') {
      job.status = 'error';
      if (!job.message || job.message.startsWith('Starting')) {
        job.message = `Pairing process exited (code ${codeNum}). Please try again.`;
      }
    }
    try {
      fs.rmSync(authDir, { recursive: true, force: true });
    } catch (_) {}
    job.proc = null;
  });

  return publicJob(job);
}

function get(id) {
  const job = jobs.get(id);
  if (!job) return null;
  return publicJob(job);
}

function cancel(id) {
  const job = jobs.get(id);
  if (!job) return false;
  cleanup(id);
  return true;
}

function activeCount() {
  let n = 0;
  for (const job of jobs.values()) if (job.status === 'pending' || job.status === 'code') n++;
  return n;
}

function shutdown() {
  for (const id of [...jobs.keys()]) cleanup(id);
}

module.exports = { start, get, cancel, activeCount, shutdown };
