require('dotenv').config();
const express = require('express');
const firebase = require('./src/firebase');
const { processBuild, activeBuilds } = require('./src/builder');
const config = require('./src/config');

const app = express();
app.use(express.json());

// ── Health check ───────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', activeBuilds: activeBuilds.size });
});

// ── Get build status ───────────────────────────────────────────────────────
app.get('/builds/:jobId', async (req, res) => {
  try {
    const build = await firebase.getBuild(req.params.jobId);
    if (!build) return res.status(404).json({ error: 'Build not found' });
    res.json(build);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Queue a new build ──────────────────────────────────────────────────────
//
// POST /builds
// Body: {
//   tarGzPath:       string  — Firebase Storage path to android.tar.gz
//   credentialsPath: string  — Firebase Storage path to credentials.json
// }
//
app.post('/builds', async (req, res) => {
  const { tarGzPath, credentialsPath } = req.body;
  if (!tarGzPath || !credentialsPath) {
    return res.status(400).json({ error: 'tarGzPath and credentialsPath are required' });
  }
  try {
    const jobId = await firebase.createBuild({ tarGzPath, credentialsPath });
    res.status(201).json({ jobId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Start server ───────────────────────────────────────────────────────────
async function main() {
  firebase.init();

  // Reset jobs left "in_progress" from a previous server run
  try {
    const count = await firebase.resetStaleBuilds();
    if (count > 0) console.log(`[Server] Reset ${count} stale in_progress build(s)`);
  } catch (e) {
    console.warn('[Server] Could not reset stale builds:', e.message);
  }

  // ── Global server heartbeat ──────────────────────────────────────────────
  const SERVER_HEARTBEAT_MS = 30_000;
  const sendServerHeartbeat = () => {
    firebase.updateServerHeartbeat({ activeBuilds: activeBuilds.size }).catch(e =>
      console.warn('[Server] Heartbeat failed:', e.message)
    );
  };
  sendServerHeartbeat();
  const serverHeartbeatTimer = setInterval(sendServerHeartbeat, SERVER_HEARTBEAT_MS);

  // ── Graceful shutdown ────────────────────────────────────────────────────
  const shutdown = async (signal) => {
    console.log(`[Server] ${signal} received — shutting down gracefully`);
    clearInterval(serverHeartbeatTimer);
    try { await firebase.markServerOffline(); } catch (e) { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));

  // Listen for pending builds in Firestore and process them
  firebase.listenForPendingBuilds((jobId, data) => {
    console.log(`[Server] New pending build detected: ${jobId}`);
    processBuild(jobId, data).catch(err =>
      console.error(`[Server] Unhandled error in build ${jobId}:`, err)
    );
  });

  app.listen(config.port, () => {
    console.log(`[Server] build-android-server running on http://localhost:${config.port}`);
    console.log(`[Server] Watching Firestore collection: ${config.buildsCollection}`);
    console.log(`[Server] Workspace path: ${config.workspacePath}`);
  });
}

main().catch(err => {
  console.error('[Server] Fatal error:', err);
  process.exit(1);
});
