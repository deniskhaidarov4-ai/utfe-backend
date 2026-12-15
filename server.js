const express = require('express');
const cors = require('cors');

const app = express();
const nodeTier = process.env.NODE_TIER || 'cloud-free';

const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isAllowedOrigin(origin) {
  if (!origin) return true; // curl / server-to-server
  if (allowedOrigins.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
  } catch {}
  return false;
}

app.use(
  cors({
    origin(origin, cb) {
      cb(null, isAllowedOrigin(origin));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type'],
  })
);
app.use(express.json({ limit: '50mb' }));

function clampTier(requested) {
  const reqTier = requested === 'local-pc' ? 'local-pc' : 'cloud-free';
  if (nodeTier === 'local-pc') return reqTier;
  return 'cloud-free'; // cloud node never runs local-pc precision
}

app.get('/', (req, res) => {
  res.json({ status: 'ok', tier: nodeTier });
});

app.post('/api/octilinearize', (req, res) => {
  const { geojson, tier } = req.body || {};
  if (!geojson) {
    return res.status(400).json({
      error: { code: 'BAD_REQUEST', message: 'geojson required' },
    });
  }
  const requestedTier = tier === 'local-pc' ? 'local-pc' : 'cloud-free';
  const effectiveTier = clampTier(requestedTier);

  res.json({
    ...geojson,
    properties: {
      ...(geojson.properties || {}),
      requestedTier,
      tier: effectiveTier,
    },
  });
});

const port = process.env.PORT || 7860;
app.listen(port, '0.0.0.0', () => {
  console.log(`listening on 0.0.0.0:${port} (tier=${nodeTier})`);
});
