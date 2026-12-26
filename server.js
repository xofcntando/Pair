#!/usr/bin/env node
/**
 * Ladybug Pair — standalone WhatsApp pairing server.
 * Deployable on Render (or any Node.js host). Enter a phone number, get a
 * WhatsApp pairing code, type it on the phone, and receive the `Ladybug!...`
 * session ID to copy into Ladybug Cloud / Ladybug Mini.
 */
'use strict';
const path = require('path');
const express = require('express');
const crypto = require('crypto');
const sessiongen = require('./lib/sessiongen');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));

const PORT = Number(process.env.PORT) || 3000;
const PAIR_KEY = String(process.env.PAIR_KEY || '').trim();

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function keyOk(req) {
  if (!PAIR_KEY) return true;
  const given = String(req.get('x-pair-key') || (req.body && req.body.key) || '').trim();
  return safeEqual(given, PAIR_KEY);
}

// Security headers
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
  next();
});

// Tiny in-memory rate limiter (per IP, sliding window)
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [ip, arr] of hits) {
      const fresh = arr.filter((t) => now - t < windowMs);
      if (fresh.length) hits.set(ip, fresh); else hits.delete(ip);
    }
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    const arr = (hits.get(req.ip) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) {
      res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
    }
    arr.push(now);
    hits.set(req.ip, arr);
    next();
  };
}
const startLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: Number(process.env.PAIR_RATE_MAX) || 8 });
const pollLimiter = rateLimit({ windowMs: 60 * 1000, max: 120 });
function requireKey(req, res, next) {
  if (keyOk(req)) return next();
  return res.status(401).json({ error: 'Access key is required.' });
}

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

app.get('/healthz', (req, res) => res.json({ ok: true, service: 'ladybug-pair', active: sessiongen.activeCount() }));

app.post('/api/pair', startLimiter, requireKey, (req, res) => {
  try {
    const job = sessiongen.start((req.body || {}).phone);
    res.json({ ok: true, job });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/api/pair/:id', pollLimiter, requireKey, (req, res) => {
  const job = sessiongen.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Pairing job not found or expired.' });
  res.json({ job });
});

app.delete('/api/pair/:id', requireKey, (req, res) => {
  sessiongen.cancel(req.params.id);
  res.json({ ok: true });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.status && err.status < 500 ? err.message : 'Server error.' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[ladybug-pair] listening on 0.0.0.0:${PORT}${PAIR_KEY ? ' (access key required)' : ''}`);
});

function shutdown() {
  sessiongen.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
