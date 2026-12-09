// ============================================================
// WebMon - Historique des états et journal d'événements
// ============================================================
//
// Le backend échantillonne régulièrement l'état des services
// et l'enregistre dans PostgreSQL. Cela permet au dashboard
// d'afficher :
// - la disponibilité de chaque service sur une période ;
// - l'évolution du nombre de services sains / en panne ;
// - les événements (pannes, rétablissements, récupérations).
//
// Un échantillon n'est enregistré que si les données du
// moniteur sont fraîches : un moniteur arrêté laisse un trou
// dans l'historique au lieu de répéter un état périmé.
// ============================================================

const SAMPLE_RETENTION_HOURS = Number(process.env.HISTORY_RETENTION_HOURS || 24);
const EVENT_RETENTION_DAYS = Number(process.env.EVENT_RETENTION_DAYS || 7);

// Nombre de colonnes visées par période sur le dashboard.
const TARGET_BUCKETS = 60;

const FAILURE_LABELS = {
  functional_failure: 'service non fonctionnel',
  container_stopped: 'conteneur arrêté',
  missing_container: 'conteneur absent',
  crash_loop: 'boucle de redémarrage',
  docker_unhealthy: 'healthcheck Docker en échec'
};

const ACTION_MESSAGES = {
  'restart:success': ['info', 'Redémarrage automatique exécuté'],
  'restart:failed': ['critical', 'Échec du redémarrage automatique'],
  'reconstruction:success': ['info', 'Conteneur reconstruit depuis son manifeste'],
  'reconstruction:failed': ['critical', 'Échec de la reconstruction du conteneur']
};

function createHistory(pool) {

  // Dernier état connu de chaque service, pour détecter
  // les transitions entre deux échantillons.
  let previous = new Map();
  let hasHistory = false;

  // ----------------------------------------------------------
  // Schéma
  // ----------------------------------------------------------

  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS service_samples (
        ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        docker_state TEXT,
        failure_confirmed BOOLEAN NOT NULL DEFAULT FALSE
      );

      CREATE INDEX IF NOT EXISTS service_samples_ts_idx
        ON service_samples (ts);

      CREATE INDEX IF NOT EXISTS service_samples_name_ts_idx
        ON service_samples (name, ts DESC);

      CREATE TABLE IF NOT EXISTS service_events (
        id SERIAL PRIMARY KEY,
        ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        dedupe_key TEXT UNIQUE
      );

      CREATE INDEX IF NOT EXISTS service_events_ts_idx
        ON service_events (ts DESC);
    `);

    // Reprend le dernier état connu pour ne pas générer de
    // faux événements après un redémarrage du backend.
    const { rows } = await pool.query(`
      SELECT DISTINCT ON (name) name, status, docker_state, failure_confirmed
      FROM service_samples
      ORDER BY name, ts DESC
    `);

    previous = new Map(rows.map(row => [row.name, {
      status: row.status,
      docker_state: row.docker_state,
      confirmed: row.failure_confirmed
    }]));

    hasHistory = rows.length > 0;
  }

  // ----------------------------------------------------------
  // Détection des événements
  // ----------------------------------------------------------

  function transitionEvents(service, before) {
    const events = [];
    const name = service.name;

    if (!before) {
      // Au tout premier démarrage, tout est "nouveau" :
      // on n'inonde pas le journal.
      if (hasHistory) {
        events.push({
          name,
          kind: 'discovered',
          severity: 'info',
          message: 'Nouveau conteneur détecté'
        });
      }

      return events;
    }

    if (before.status !== service.status) {

      if (service.status === 'critical') {
        const reason = FAILURE_LABELS[service.failure.type];

        events.push({
          name,
          kind: 'failure',
          severity: 'warning',
          message: reason
            ? `Panne détectée : ${reason}`
            : 'Panne détectée'
        });
      }

      if (service.status === 'ok' && before.status === 'critical') {
        events.push({
          name,
          kind: 'recovered',
          severity: 'good',
          message: 'Service rétabli'
        });
      }
    }

    if (service.failure.confirmed && !before.confirmed) {
      events.push({
        name,
        kind: 'confirmed',
        severity: 'critical',
        message:
          `Panne confirmée après ${service.failure.consecutive} échecs consécutifs`
      });
    }

    return events;
  }

  // Les actions de récupération sont lues depuis
  // recovery-action-state.json. La clé de déduplication évite
  // de les enregistrer deux fois.
  function actionEvents(service) {
    const recovery = service.recovery;

    if (!recovery.last_action_at || !recovery.last_action) {
      return [];
    }

    const message = ACTION_MESSAGES[
      `${recovery.last_action}:${recovery.last_result}`
    ];

    if (!message) {
      return [];
    }

    const ageHours = (Date.now() / 1000 - recovery.last_action_at) / 3600;

    if (ageHours > EVENT_RETENTION_DAYS * 24) {
      return [];
    }

    return [{
      name: service.name,
      kind: recovery.last_action,
      severity: message[0],
      message: message[1],
      ts: new Date(recovery.last_action_at * 1000),
      dedupe_key:
        `action:${service.name}:${recovery.last_action}:${recovery.last_action_at}`
    }];
  }

  // ----------------------------------------------------------
  // Enregistrement d'un échantillon
  // ----------------------------------------------------------

  async function record(snapshot) {
    const services = snapshot.services;
    const events = [];

    for (const service of services) {
      events.push(...transitionEvents(service, previous.get(service.name)));
      events.push(...actionEvents(service));
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      if (services.length > 0) {
        await client.query(
          `INSERT INTO service_samples (ts, name, status, docker_state, failure_confirmed)
           SELECT NOW(), * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::boolean[])`,
          [
            services.map(s => s.name),
            services.map(s => s.status),
            services.map(s => s.docker_state),
            services.map(s => s.failure.confirmed)
          ]
        );
      }

      for (const event of events) {
        await client.query(
          `INSERT INTO service_events (ts, name, kind, severity, message, dedupe_key)
           VALUES (COALESCE($1, NOW()), $2, $3, $4, $5, $6)
           ON CONFLICT (dedupe_key) DO NOTHING`,
          [
            event.ts || null,
            event.name,
            event.kind,
            event.severity,
            event.message,
            event.dedupe_key || null
          ]
        );
      }

      await client.query('COMMIT');

    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;

    } finally {
      client.release();
    }

    for (const service of services) {
      previous.set(service.name, {
        status: service.status,
        docker_state: service.docker_state,
        confirmed: service.failure.confirmed
      });
    }

    hasHistory = true;
  }

  // ----------------------------------------------------------
  // Purge
  // ----------------------------------------------------------

  async function prune() {
    await pool.query(
      `DELETE FROM service_samples
       WHERE ts < NOW() - make_interval(hours => $1::int)`,
      [SAMPLE_RETENTION_HOURS]
    );

    await pool.query(
      `DELETE FROM service_events
       WHERE ts < NOW() - make_interval(days => $1::int)`,
      [EVENT_RETENTION_DAYS]
    );
  }

  // ----------------------------------------------------------
  // Lecture pour le dashboard
  // ----------------------------------------------------------

  // Agrège les échantillons par tranche de temps.
  // Pour chaque tranche et chaque service, on retient l'état
  // le plus grave observé (une panne brève reste visible).
  async function query(rangeSeconds) {
    const bucketSeconds = Math.max(15, Math.round(rangeSeconds / TARGET_BUCKETS));

    const { rows } = await pool.query(
      `SELECT
         name,
         (FLOOR(EXTRACT(EPOCH FROM ts) / $2::int) * $2::int)::bigint AS bucket,
         MAX(CASE status
               WHEN 'critical' THEN 4
               WHEN 'starting' THEN 3
               WHEN 'ok' THEN 2
               WHEN 'unconfigured' THEN 1
               ELSE 0
             END) AS severity,
         COUNT(*) FILTER (WHERE status = 'ok') AS ok_samples,
         COUNT(*) FILTER (WHERE status = 'critical') AS critical_samples
       FROM service_samples
       WHERE ts >= NOW() - make_interval(secs => $1::double precision)
       GROUP BY name, bucket
       ORDER BY bucket`,
      [rangeSeconds, bucketSeconds]
    );

    const nowSeconds = Math.floor(Date.now() / 1000);
    const lastBucket = Math.floor(nowSeconds / bucketSeconds) * bucketSeconds;
    const firstBucket =
      Math.floor((nowSeconds - rangeSeconds) / bucketSeconds) * bucketSeconds +
      bucketSeconds;

    const buckets = [];

    for (let t = firstBucket; t <= lastBucket; t += bucketSeconds) {
      buckets.push(t);
    }

    const bucketIndex = new Map(buckets.map((t, i) => [t, i]));
    const severityName = { 4: 'critical', 3: 'starting', 2: 'ok', 1: 'unconfigured' };

    const perService = {};
    const totals = buckets.map(t => ({
      t, ok: 0, critical: 0, starting: 0, unconfigured: 0, samples: 0
    }));

    let okSamples = 0;
    let criticalSamples = 0;

    for (const row of rows) {
      const index = bucketIndex.get(Number(row.bucket));

      if (index === undefined) {
        continue;
      }

      if (!perService[row.name]) {
        perService[row.name] = {
          strip: buckets.map(() => null),
          ok_samples: 0,
          critical_samples: 0
        };
      }

      const entry = perService[row.name];
      const status = severityName[row.severity] || null;
      const ok = Number(row.ok_samples);
      const critical = Number(row.critical_samples);

      entry.strip[index] = status;
      entry.ok_samples += ok;
      entry.critical_samples += critical;

      if (status) {
        totals[index][status] += 1;
        totals[index].samples += 1;
      }

      okSamples += ok;
      criticalSamples += critical;
    }

    // Disponibilité = temps "ok" / temps contrôlé.
    // Les services sans contrôle ou en démarrage n'entrent
    // pas dans le calcul.
    for (const entry of Object.values(perService)) {
      const measured = entry.ok_samples + entry.critical_samples;
      entry.availability = measured > 0 ? entry.ok_samples / measured : null;
    }

    const measured = okSamples + criticalSamples;

    return {
      range_seconds: rangeSeconds,
      bucket_seconds: bucketSeconds,
      buckets: totals,
      per_service: perService,
      availability: measured > 0 ? okSamples / measured : null
    };
  }

  async function events(limit) {
    const { rows } = await pool.query(
      `SELECT id, ts, name, kind, severity, message
       FROM service_events
       ORDER BY ts DESC, id DESC
       LIMIT $1::int`,
      [limit]
    );

    return rows;
  }

  // Nombre d'événements par type depuis `rangeSeconds`.
  async function eventCounts(rangeSeconds) {
    const { rows } = await pool.query(
      `SELECT kind, COUNT(*)::int AS count
       FROM service_events
       WHERE ts >= NOW() - make_interval(secs => $1::double precision)
       GROUP BY kind`,
      [rangeSeconds]
    );

    return Object.fromEntries(rows.map(row => [row.kind, row.count]));
  }

  return { init, record, prune, query, events, eventCounts };
}

module.exports = { createHistory };
