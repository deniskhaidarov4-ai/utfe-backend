const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors()); // tighten to HF origins once the URL is live
app.use(express.json({ limit: '50mb' }));

app.get('/', (req, res) => {
  res.json({ status: 'ok', tier: process.env.NODE_TIER || 'cloud-free' });
});

app.post('/api/octilinearize', (req, res) => {
  const { geojson, tier } = req.body || {};
  if (!geojson) {
    return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'geojson required' } });
  }
  // Stub: echo input unchanged so the frontend can be wired before LOOM exists
  res.json({ ...geojson, properties: { ...(geojson.properties || {}), tier: tier || null } });
});

const port = process.env.PORT || 7860;
app.listen(port, '0.0.0.0', () => {
  console.log(`listening on 0.0.0.0:${port}`);
});
