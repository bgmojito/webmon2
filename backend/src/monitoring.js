// ============================================================
// WebMon - Lecture de l'état produit par webmon-monitor
// ============================================================
//
// Le backend n'a pas accès au socket Docker. Il lit uniquement
// les fichiers JSON écrits par webmon-monitor dans /runtime
// (et la politique de récupération dans /config).
//
// Ce module fournit :
// - buildContainers() : la liste utilisée par GET /api/containers
// - buildSnapshot()   : la vue complète utilisée par le dashboard
// ============================================================

const fs = require('fs/promises');

const FILES = {
  containers:
    process.env.CONTAINERS_FILE || '/runtime/containers.json',
  functional:
    process.env.FUNCTIONAL_FILE || '/runtime/functional.json',
  http:
    process.env.HTTP_FUNCTIONAL_FILE || '/runtime/http-functional.json',
  failureState:
    process.env.FAILURE_STATE_FILE || '/runtime/failure-state.json',
  actionState:
    process.env.RECOVERY_ACTION_STATE_FILE || '/runtime/recovery-action-state.json',
  policies:
    process.env.RECOVERY_POLICIES_FILE || '/config/recovery-policies.json'
};

// Nombre d'échecs consécutifs avant confirmation d'une panne.
// Doit correspondre à FAILURE_THRESHOLD côté webmon-monitor.
const FAILURE_THRESHOLD = Number(process.env.FAILURE_THRESHOLD || 3);

// Au-delà de ce délai sans mise à jour des fichiers runtime,
// on considère que webmon-monitor ne tourne plus.
const MONITOR_STALE_SECONDS = Number(process.env.MONITOR_STALE_SECONDS || 60);

// Ordre de gravité, utilisé pour trier et agréger.
const STATUS_SEVERITY = {
  critical: 4,
  starting: 3,
  ok: 2,
  unconfigured: 1
};


// ============================================================
// Lecture de fichiers
// ============================================================

// Lit un fichier JSON. Retourne `fallback` s'il est absent
// ou invalide, sans jamais lever d'exception.
async function readJson(file, fallback) {
  try {
    const [raw, stat] = await Promise.all([
      fs.readFile(file, 'utf8'),
      fs.stat(file)
    ]);

    return { data: JSON.parse(raw), mtime: stat.mtimeMs, ok: true };

  } catch (e) {
    return { data: fallback, mtime: null, ok: false };
  }
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}


// ============================================================
// Conteneurs Docker (docker ps --format '{{json .}}')
// ============================================================

// Les composants techniques (webmon-monitor, webmon-probe)
// portent le label webmon.internal=true et sont masqués.
function isInternal(container) {
  return String(container.Labels || '')
    .split(',')
    .map(label => label.trim())
    .includes('webmon.internal=true');
}

// `docker ps` ne fournit pas de champ HealthStatus : l'état du
// healthcheck apparaît seulement dans le texte Status, par
// exemple "Up 3 minutes (healthy)". On le lit depuis ce texte
// lorsque le champ n'existe pas.
function getHealthStatus(container) {
  if (container.HealthStatus) {
    return String(container.HealthStatus).toLowerCase();
  }

  const match = /\((healthy|unhealthy|health: starting)\)/i
    .exec(String(container.Status || ''));

  if (!match) {
    return '';
  }

  return match[1].toLowerCase() === 'health: starting'
    ? 'starting'
    : match[1].toLowerCase();
}


// ============================================================
// Fusion conteneur + meilleur contrôle fonctionnel
// ============================================================
//
// Priorité :
// 1. contrôle WebMon personnalisé (heartbeat)
// 2. healthcheck Docker natif
// 3. contrôle HTTP automatique
// 4. aucun contrôle
// ============================================================

function mergeFunctional(container, customFunctional, httpFunctional) {

  if (customFunctional) {
    return {
      configured: true,
      source: 'webmon',
      running: customFunctional.running === 1,
      functional: customFunctional.functional === 1,
      heartbeat_age: customFunctional.heartbeat_age,
      max_age: customFunctional.max_age
    };
  }

  const healthStatus = getHealthStatus(container);

  if (
    healthStatus === 'healthy' ||
    healthStatus === 'unhealthy' ||
    healthStatus === 'starting'
  ) {
    return {
      configured: true,
      source: 'docker-healthcheck',
      health_status: healthStatus,
      functional: healthStatus === 'healthy'
    };
  }

  if (httpFunctional) {
    return {
      configured: true,
      source: 'auto-http',
      running: httpFunctional.running === 1,
      functional: httpFunctional.functional === 1,
      mode: httpFunctional.mode,
      port: httpFunctional.port,
      url: httpFunctional.url,
      status_code: httpFunctional.status_code
    };
  }

  return { configured: false, source: null };
}

function indexByName(items) {
  const map = new Map();

  for (const item of asArray(items)) {
    if (item && item.name) {
      map.set(item.name, item);
    }
  }

  return map;
}


// ============================================================
// GET /api/containers
// ============================================================

async function buildContainers() {

  // containers.json est obligatoire : sans lui, l'appelant
  // renvoie une erreur 500 (comportement historique).
  const containers = JSON.parse(
    await fs.readFile(FILES.containers, 'utf8')
  );

  const [functional, http] = await Promise.all([
    readJson(FILES.functional, []),
    readJson(FILES.http, [])
  ]);

  if (!functional.ok) {
    console.warn('functional.json unavailable - continuing without custom checks');
  }

  if (!http.ok) {
    console.warn('http-functional.json unavailable - continuing without HTTP checks');
  }

  const functionalByName = indexByName(functional.data);
  const httpByName = indexByName(http.data);

  return asArray(containers)
    .filter(container => !isInternal(container))
    .map(container => ({
      ...container,
      webmon: mergeFunctional(
        container,
        functionalByName.get(container.Names),
        httpByName.get(container.Names)
      )
    }));
}


// ============================================================
// Vue complète pour le dashboard
// ============================================================

// Statut déduit lorsque failure-state.json ne connaît pas
// encore le conteneur (même règles que evaluate-failures.sh).
function deriveStatus(webmon, dockerState) {
  if (!webmon.configured) {
    return 'unconfigured';
  }

  if (webmon.source === 'docker-healthcheck') {
    if (dockerState !== 'running') return 'critical';
    if (webmon.health_status === 'starting') return 'starting';
  }

  return webmon.functional ? 'ok' : 'critical';
}

function countBy(items, key) {
  const counts = {};

  for (const item of items) {
    const value = key(item);
    counts[value] = (counts[value] || 0) + 1;
  }

  return counts;
}

async function buildSnapshot() {

  const [
    containersFile,
    functionalFile,
    httpFile,
    failureFile,
    actionFile,
    policyFile
  ] = await Promise.all([
    readJson(FILES.containers, []),
    readJson(FILES.functional, []),
    readJson(FILES.http, []),
    readJson(FILES.failureState, []),
    readJson(FILES.actionState, {}),
    readJson(FILES.policies, {})
  ]);

  const now = Date.now();

  // ----------------------------------------------------------
  // Fraîcheur des données du moniteur
  // ----------------------------------------------------------

  const lastUpdate = Math.max(
    containersFile.mtime || 0,
    failureFile.mtime || 0
  ) || null;

  const ageSeconds = lastUpdate === null
    ? null
    : Math.max(0, Math.round((now - lastUpdate) / 1000));

  // ----------------------------------------------------------
  // Index
  // ----------------------------------------------------------

  const containers = asArray(containersFile.data)
    .filter(container => !isInternal(container));

  const containerByName = new Map(
    containers.map(container => [container.Names, container])
  );

  const functionalByName = indexByName(functionalFile.data);
  const httpByName = indexByName(httpFile.data);
  const failureByName = indexByName(failureFile.data);
  const actions = asObject(actionFile.data);
  const policy = asObject(policyFile.data);
  const policyContainers = asObject(policy.containers);
  const defaultMode = asObject(policy.default).mode || 'observe-only';

  // Union : conteneurs présents + conteneurs connus mais
  // disparus (docker_state = missing dans failure-state).
  const names = new Set([
    ...containerByName.keys(),
    ...failureByName.keys()
  ]);

  // ----------------------------------------------------------
  // Une ligne par service
  // ----------------------------------------------------------

  const services = [...names].map(name => {

    const container = containerByName.get(name) || {};
    const failure = failureByName.get(name) || null;
    const action = asObject(actions[name]);
    const containerPolicy = asObject(policyContainers[name]);

    const check = mergeFunctional(
      container,
      functionalByName.get(name),
      httpByName.get(name)
    );

    const dockerState = String(
      (failure && failure.docker_state) ||
      container.State ||
      'unknown'
    ).toLowerCase();

    // failure-state.json est la source de vérité du moteur
    // (il utilise docker inspect). Sinon on déduit le statut.
    const status = failure && STATUS_SEVERITY[failure.status]
      ? failure.status
      : deriveStatus(check, dockerState);

    // La source du contrôle retenue par le moteur prime.
    if (failure && failure.source !== undefined) {
      check.source = failure.source;
      check.configured = failure.source !== null;
    }

    if (failure && failure.health_status && !check.health_status) {
      check.health_status = failure.health_status;
    }

    return {
      name,
      id: container.ID || null,
      image: container.Image || null,
      docker_state: dockerState,
      docker_status: container.Status || null,
      running_for: container.RunningFor || null,
      ports: container.Ports || '',
      networks: container.Networks || '',

      status,

      check,

      failure: {
        type: failure ? failure.failure_type : null,
        consecutive: failure ? failure.consecutive_failures || 0 : 0,
        confirmed: failure ? failure.failure_confirmed === true : false,
        threshold: FAILURE_THRESHOLD
      },

      recovery: {
        mode:
          (failure && failure.recovery_mode) ||
          containerPolicy.mode ||
          defaultMode,
        maintenance: containerPolicy.maintenance === true,
        decision: failure ? failure.recovery_decision || 'none' : 'none',
        manifest: Boolean(failure && failure.recovery_manifest),
        captured_at: (failure && failure.captured_at) || null,
        incident_active: action.incident_active === true,
        restart_attempted: action.restart_attempted === true,
        reconstruction_attempted: action.reconstruction_attempted === true,
        last_action: action.last_action || null,
        last_result: action.last_result || null,
        last_action_at:
          typeof action.last_action_at === 'number'
            ? action.last_action_at
            : null
      }
    };
  });

  services.sort((a, b) =>
    (STATUS_SEVERITY[b.status] - STATUS_SEVERITY[a.status]) ||
    (Number(b.failure.confirmed) - Number(a.failure.confirmed)) ||
    a.name.localeCompare(b.name)
  );

  // ----------------------------------------------------------
  // Synthèse
  // ----------------------------------------------------------

  const byStatus = countBy(services, s => s.status);

  const summary = {
    total: services.length,
    ok: byStatus.ok || 0,
    critical: byStatus.critical || 0,
    starting: byStatus.starting || 0,
    unconfigured: byStatus.unconfigured || 0,

    confirmed: services.filter(s => s.failure.confirmed).length,
    missing: services.filter(s => s.docker_state === 'missing').length,
    running: services.filter(s => s.docker_state === 'running').length,
    incidents: services.filter(s => s.recovery.incident_active).length,
    maintenance: services.filter(s => s.recovery.maintenance).length,

    by_source: countBy(services, s => s.check.source || 'none'),
    by_mode: countBy(services, s => s.recovery.mode)
  };

  return {
    generated_at: new Date(now).toISOString(),

    monitor: {
      available: lastUpdate !== null,
      last_update: lastUpdate ? new Date(lastUpdate).toISOString() : null,
      age_seconds: ageSeconds,
      stale: ageSeconds === null || ageSeconds > MONITOR_STALE_SECONDS,
      stale_after_seconds: MONITOR_STALE_SECONDS,
      engine_state: failureFile.ok
    },

    policy: {
      default_mode: defaultMode
    },

    summary,
    services
  };
}

module.exports = {
  buildContainers,
  buildSnapshot,
  getHealthStatus,
  STATUS_SEVERITY
};
