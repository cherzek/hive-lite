const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 8080;
const YT_API_KEY = process.env.YT_API_KEY || '';
const SYNC_SECRET = process.env.SYNC_SECRET || '';

app.use(cors());
app.use(express.json({ limit: '256kb' }));

const BLOCKED_TERMS = [
  'explicit', 'uncensored', 'nsfw', 'xxx', 'porn',
  'shit', 'fuck', 'bitch', 'asshole', 'bastard', 'dick', 'nigga', 'nigger', 'fag'
];

// In-memory sanitized queue cache keyed by roomId (default: 'default')
const roomFeeds = new Map();

function isCleanMetadata(title = '', channel = '') {
  const text = `${title} ${channel}`.toLowerCase();
  return !BLOCKED_TERMS.some(term => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(text);
  });
}

function parseIsoDurationToSec(iso = '') {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m) return 0;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

/**
 * GET /search?q=...&maxSec=300&suffix=clean
 */
app.get('/search', async (req, res) => {
  try {
    if (!YT_API_KEY) {
      return res.status(500).json({ ok: false, error: 'Missing YT_API_KEY environment variable.' });
    }

    const rawQuery = String(req.query.q || '').trim();
    if (!rawQuery) {
      return res.status(400).json({ ok: false, error: 'Missing query parameter q.' });
    }

    const maxSec = Math.max(30, Math.min(3600, Number(req.query.maxSec || 300)));
    const suffix = String(req.query.suffix !== undefined ? req.query.suffix : 'clean').trim();
    const fullQuery = suffix ? `${rawQuery} ${suffix}` : rawQuery;

    const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
    searchUrl.searchParams.set('part', 'snippet');
    searchUrl.searchParams.set('type', 'video');
    searchUrl.searchParams.set('videoEmbeddable', 'true');
    searchUrl.searchParams.set('videoCategoryId', '10');
    searchUrl.searchParams.set('safeSearch', 'strict');
    searchUrl.searchParams.set('maxResults', '10');
    searchUrl.searchParams.set('q', fullQuery);
    searchUrl.searchParams.set('key', YT_API_KEY);

    const searchResp = await fetch(searchUrl.toString());
    const searchJson = await searchResp.json();
    if (!searchResp.ok) {
      return res.status(searchResp.status).json({
        ok: false,
        error: searchJson.error?.message || 'YouTube search failed.'
      });
    }

    const candidates = (searchJson.items || [])
      .map(item => ({
        videoId: item.id?.videoId || '',
        title: item.snippet?.title || '',
        channel: item.snippet?.channelTitle || '',
        thumb: item.snippet?.thumbnails?.medium?.url || ''
      }))
      .filter(v => v.videoId && isCleanMetadata(v.title, v.channel));

    if (!candidates.length) {
      return res.json({ ok: true, results: [] });
    }

    const ids = candidates.map(c => c.videoId).join(',');
    const detailsUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    detailsUrl.searchParams.set('part', 'contentDetails,status');
    detailsUrl.searchParams.set('id', ids);
    detailsUrl.searchParams.set('key', YT_API_KEY);

    const detailsResp = await fetch(detailsUrl.toString());
    const detailsJson = await detailsResp.json();
    const metaById = {};

    (detailsJson.items || []).forEach(d => {
      metaById[d.id] = {
        durationSec: parseIsoDurationToSec(d.contentDetails?.duration),
        embeddable: d.status?.embeddable !== false
      };
    });

    const results = candidates
      .map(c => {
        const meta = metaById[c.videoId] || { durationSec: 0, embeddable: true };
        return { ...c, durationSec: meta.durationSec, embeddable: meta.embeddable };
      })
      .filter(v => v.embeddable && v.durationSec > 0 && v.durationSec <= maxSec)
      .slice(0, 6);

    return res.json({ ok: true, results });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Search proxy error.' });
  }
});

/**
 * POST /sync-queue
 */
app.post('/sync-queue', (req, res) => {
  if (SYNC_SECRET && req.headers['x-sync-secret'] !== SYNC_SECRET) {
    return res.status(401).json({ ok: false, error: 'Unauthorized sync secret.' });
  }

  const roomId = String(req.body?.roomId || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  const rawApproved = Array.isArray(req.body?.approved) ? req.body.approved : [];

  const sanitizedApproved = rawApproved
    .map(item => ({
      videoId: String(item.videoId || '').trim(),
      title: String(item.title || '').trim(),
      channel: String(item.channel || '').trim(),
      durationSec: Number(item.durationSec || 0),
      netScore: Number(item.netScore ?? ((Number(item.upvotes || 0)) - (Number(item.downvotes || 0))))
    }))
    .filter(item => item.videoId && item.title)
    .sort((a, b) => b.netScore - a.netScore);

  roomFeeds.set(roomId, {
    updatedAt: new Date().toISOString(),
    approved: sanitizedApproved
  });

  return res.json({ ok: true, roomId, count: sanitizedApproved.length });
});

/**
 * GET /queue.json?room=default
 */
app.get('/queue.json', (req, res) => {
  const roomId = String(req.query.room || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  const entry = roomFeeds.get(roomId) || { updatedAt: null, approved: [] };
  res.json({
    ok: true,
    roomId,
    updatedAt: entry.updatedAt,
    approved: entry.approved
  });
});

app.get('/healthz', (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`Hive Lite Cloud Run service listening on port ${PORT}`);
});