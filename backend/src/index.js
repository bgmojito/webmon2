const express = require('express');
const cors = require('cors');
const client = require('prom-client');
const { pool, initDb, getTasks, createTask, updateTask, deleteTask } = require('./db');
const { buildContainers, buildSnapshot } = require('./monitoring');
const { createHistory } = require('./history');
const app = express();
app.use(cors());
app.use(express.json());
// === Prometheus metrics ===
const register = new client.Registry();
client.collectDefaultMetrics({ register });
const httpRequests = new client.Counter({
  name: 'http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['method', 'route', 'status'],
  registers: [register]
});
const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5],
  registers: [register]
});
app.use((req, res, next) => {
  const end = httpDuration.startTimer({ method: req.method, route: req.path });
  res.on('finish', () => {
    httpRequests.inc({ method: req.method, route: req.path, status: res.statusCode });
    console.log(`${new Date().toISOString()} ${req.method} ${req.path} ${res.statusCode}`);
    end();
  });
  next();
});

// === Docker containers discovery ===
//
// La lecture et la fusion des fichiers produits par
// webmon-monitor sont regroupées dans monitoring.js.

app.get('/api/containers', async (req, res) => {
  try {
    res.json(await buildContainers());
  } catch (e) {
    console.error('GET /api/containers failed', e);
    res.status(500).json({ error: 'containers discovery unavailable' });
  }
});


// === Dashboard ===

const history = createHistory(pool);
let historyReady = false;

const RANGES = { '1h': 3600, '6h': 6 * 3600, '24h': 24 * 3600 };
const EVENTS_LIMIT = 50;

app.get('/api/dashboard', async (req, res) => {
  const rangeKey = RANGES[req.query.range] ? req.query.range : '1h';
  const rangeSeconds = RANGES[rangeKey];

  try {
    const snapshot = await buildSnapshot();

    let historyData = null;
    let events = [];
    let eventCounts = {};

    // L'historique est un plus : s'il est indisponible,
    // le dashboard affiche quand même l'état courant.
    if (historyReady) {
      try {
        [historyData, events, eventCounts] = await Promise.all([
          history.query(rangeSeconds),
          history.events(EVENTS_LIMIT),
          history.eventCounts(rangeSeconds)
        ]);
      } catch (e) {
        console.error('dashboard history unavailable', e.message);
      }
    }

    res.json({
      ...snapshot,
      range: rangeKey,
      history: historyData,
      events,
      event_counts: eventCounts
    });

  } catch (e) {
    console.error('GET /api/dashboard failed', e);
    res.status(500).json({ error: 'dashboard unavailable' });
  }
});


// === Métriques WebMon pour Prometheus / Grafana ===

const servicesGauge = new client.Gauge({
  name: 'webmon_services',
  help: 'Nombre de services WebMon par statut fonctionnel',
  labelNames: ['status'],
  registers: [register]
});

const serviceStatusGauge = new client.Gauge({
  name: 'webmon_service_status',
  help: 'Statut fonctionnel courant de chaque service (1 = statut actuel)',
  labelNames: ['name', 'status'],
  registers: [register]
});

const serviceFailuresGauge = new client.Gauge({
  name: 'webmon_service_consecutive_failures',
  help: 'Echecs consecutifs observes par le moteur WebMon',
  labelNames: ['name'],
  registers: [register]
});

const confirmedGauge = new client.Gauge({
  name: 'webmon_failures_confirmed',
  help: 'Nombre de pannes confirmees',
  registers: [register]
});

const monitorAgeGauge = new client.Gauge({
  name: 'webmon_monitor_data_age_seconds',
  help: 'Age des donnees produites par webmon-monitor',
  registers: [register]
});

function updateMetrics(snapshot) {
  servicesGauge.reset();
  serviceStatusGauge.reset();
  serviceFailuresGauge.reset();

  for (const status of ['ok', 'critical', 'starting', 'unconfigured']) {
    servicesGauge.set({ status }, snapshot.summary[status]);
  }

  for (const service of snapshot.services) {
    serviceStatusGauge.set({ name: service.name, status: service.status }, 1);
    serviceFailuresGauge.set({ name: service.name }, service.failure.consecutive);
  }

  confirmedGauge.set(snapshot.summary.confirmed);

  if (snapshot.monitor.age_seconds !== null) {
    monitorAgeGauge.set(snapshot.monitor.age_seconds);
  }
}


// === Echantillonnage périodique ===

const SAMPLE_INTERVAL_MS =
  Number(process.env.HISTORY_SAMPLE_SECONDS || 15) * 1000;

let lastPrune = 0;

async function sample() {
  try {
    const snapshot = await buildSnapshot();

    updateMetrics(snapshot);

    // Un moniteur arrêté ne doit pas remplir l'historique
    // avec un état périmé.
    if (!historyReady || snapshot.monitor.stale) {
      return;
    }

    await history.record(snapshot);

    if (Date.now() - lastPrune > 3600 * 1000) {
      lastPrune = Date.now();
      await history.prune();
    }

  } catch (e) {
    console.error('dashboard sampling failed', e.message);
  }
}


// === Routes ===
app.get('/health', (req, res) => res.json({ status: 'ok' }));
app.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});
app.get('/api/tasks', async (req, res) => {
  try {
    const tasks = await getTasks();
    res.json(tasks);
  } catch (e) {
    console.error('GET /tasks failed', e);
    res.status(500).json({ error: 'internal' });
  }
});
app.post('/api/tasks', async (req, res) => {
  try {
    const task = await createTask(req.body.title);
    res.status(201).json(task);
  } catch (e) {
    console.error('POST /tasks failed', e);
    res.status(500).json({ error: 'internal' });
  }
});
app.patch('/api/tasks/:id', async (req, res) => {
  try {
    const task = await updateTask(req.params.id, req.body.done);
    res.json(task);
  } catch (e) {
    console.error('PATCH /tasks failed', e);
    res.status(500).json({ error: 'internal' });
  }
});
app.delete('/api/tasks/:id', async (req, res) => {
  try {
    const task = await deleteTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'not found' });
    res.status(200).json(task);
  } catch (e) {
    console.error('DELETE /tasks failed', e);
    res.status(500).json({ error: 'internal' });
  }
});
const PORT = process.env.PORT || 3001;
initDb().then(async () => {
  try {
    await history.init();
    historyReady = true;
  } catch (e) {
    console.error('dashboard history disabled', e.message);
  }

  sample();
  setInterval(sample, SAMPLE_INTERVAL_MS);

  app.listen(PORT, () => console.log(`Backend listening on ${PORT}`));
}).catch(err => {
  console.error('DB init failed', err);
  process.exit(1);
});
