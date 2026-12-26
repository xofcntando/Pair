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
const sessiongen = require('./lib/sessiongen');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));

const PORT = Number(process.env.PORT) || 3000;
const PAIR_KEY = String(process.env.PAIR_KEY || '').trim();

function keyOk(req) {
  if (!PAIR_KEY) return true;
  const given = String(req.get('x-pair-key') || (req.body && req.body.key) || req.query.key || '').trim();
  return given === PAIR_KEY;
}
function requireKey(req, res, next) {
  if (keyOk(req)) return next();
  return res.status(401).json({ error: 'Access key is required.' });
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/healthz', (req, res) => res.json({ ok: true, service: 'ladybug-pair', active: sessiongen.activeCount() }));

app.post('/api/pair', requireKey, (req, res) => {
  try {
    const job = sessiongen.start((req.body || {}).phone);
    res.json({ ok: true, job });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/api/pair/:id', requireKey, (req, res) => {
  const job = sessiongen.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Pairing job not found or expired.' });
  res.json({ job });
});

app.delete('/api/pair/:id', requireKey, (req, res) => {
  sessiongen.cancel(req.params.id);
  res.json({ ok: true });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[ladybug-pair] listening on 0.0.0.0:${PORT}${PAIR_KEY ? ' (access key required)' : ''}`);
});
