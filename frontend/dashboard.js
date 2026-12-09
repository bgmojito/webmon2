// ============================================================
// WebMon - Dashboard
// ============================================================
//
// Affiche l'état des services surveillés par WebMon à partir
// de GET /api/dashboard :
// - synthèse globale et disponibilité ;
// - indicateurs clés ;
// - évolution des états dans le temps ;
// - journal d'événements ;
// - tableau détaillé des services ;
// - répartition des contrôles et des politiques.
//
// Toutes les valeurs venant de Docker (noms, images, URL...)
// sont insérées avec textContent, jamais avec innerHTML.
// ============================================================

(function () {
  'use strict';

  const API = '/api';
  const REFRESH_MS = 10000;

  const RANGE_LABELS = {
    '1h': 'dernière heure',
    '6h': '6 dernières heures',
    '24h': '24 dernières heures'
  };

  // Ordre d'empilement : les pannes partent de la ligne de base.
  const STACK_ORDER = ['critical', 'starting', 'ok', 'unconfigured'];

  const STATUS_META = {
    critical: { label: 'En panne', legend: 'En panne', icon: 'cross' },
    starting: { label: 'Démarrage', legend: 'Démarrage', icon: 'clock' },
    ok: { label: 'Fonctionnel', legend: 'Fonctionnels', icon: 'check' },
    unconfigured: { label: 'Sans contrôle', legend: 'Sans contrôle', icon: 'dash' }
  };

  const SOURCE_LABELS = {
    webmon: 'Heartbeat WebMon',
    'docker-healthcheck': 'Healthcheck Docker',
    'auto-http': 'HTTP automatique',
    none: 'Aucun contrôle'
  };

  const MODE_LABELS = {
    'observe-only': 'Observation seule',
    restart: 'Redémarrage',
    reconstruct: 'Reconstruction'
  };

  const FAILURE_LABELS = {
    functional_failure: 'Service non fonctionnel',
    container_stopped: 'Conteneur arrêté',
    missing_container: 'Conteneur absent',
    crash_loop: 'Boucle de redémarrage',
    docker_unhealthy: 'Healthcheck Docker en échec',
    starting: 'En démarrage',
    unconfigured: 'Aucun contrôle',
    none: 'Aucune'
  };

  const DECISION_LABELS = {
    none: 'Aucune',
    no_action: 'Aucune action (observation seule)',
    restart_candidate: 'Redémarrage prévu',
    reconstruct_candidate: 'Reconstruction prévue',
    reconstruction_not_authorized: 'Reconstruction non autorisée'
  };

  const ACTION_LABELS = {
    restart: 'Redémarrage',
    reconstruction: 'Reconstruction',
    recovered: 'Incident clôturé'
  };

  const DOCKER_STATE_CLASS = {
    running: 'ok',
    restarting: 'warning',
    exited: 'critical',
    dead: 'critical',
    missing: 'critical'
  };

  const EVENT_ICONS = {
    critical: 'cross',
    warning: 'alert',
    good: 'check',
    info: 'info'
  };

  const state = {
    range: localStorage.getItem('webmon.range') || '1h',
    filter: 'all',
    search: '',
    expanded: new Set(),
    data: null,
    error: null,
    requestId: 0,
    chartCursor: null
  };

  if (!RANGE_LABELS[state.range]) {
    state.range = '1h';
  }


  // ==========================================================
  // OUTILS DOM
  // ==========================================================

  const $ = id => document.getElementById(id);

  function el(tag, props, ...children) {
    const node = document.createElement(tag);

    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;

      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }

    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }

    return node;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);

    for (const [key, value] of Object.entries(attrs || {})) {
      node.setAttribute(key, value);
    }

    return node;
  }

  const ICON_PATHS = {
    check: 'M4 8.5l2.5 2.5L12 5.5',
    cross: 'M5 5l6 6M11 5l-6 6',
    clock: 'M8 5v3.2l2 1.3',
    dash: 'M5 8h6',
    alert: 'M8 4.5v4.2M8 11.2v.3',
    info: 'M8 7.5v3.8M8 4.8v.3'
  };

  function icon(name) {
    const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'icon', 'aria-hidden': 'true' });

    if (name === 'clock' || name === 'info') {
      svg.append(svgEl('circle', { cx: 8, cy: 8, r: 6 }));
    }

    svg.append(svgEl('path', { d: ICON_PATHS[name] || ICON_PATHS.dash }));
    return svg;
  }

  function statusBadge(status, label) {
    const meta = STATUS_META[status] || STATUS_META.unconfigured;

    return el('span', { class: `badge badge-${status}` },
      icon(meta.icon),
      el('span', { text: label || meta.label })
    );
  }


  // ==========================================================
  // FORMATAGE
  // ==========================================================

  const percentFormat = new Intl.NumberFormat('fr-FR', {
    style: 'percent',
    minimumFractionDigits: 0,
    maximumFractionDigits: 1
  });

  // Arrondi vers le bas : 99,96 % ne doit pas s'afficher 100 %.
  function formatPercent(value) {
    if (value === null || value === undefined || Number.isNaN(value)) return '—';
    return percentFormat.format(Math.floor(value * 1000) / 1000);
  }

  function plural(count, singular, pluralForm) {
    return `${count} ${count > 1 ? (pluralForm || singular + 's') : singular}`;
  }

  function formatClock(epochSeconds) {
    return new Date(epochSeconds * 1000).toLocaleTimeString('fr-FR', {
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function formatDateTime(date) {
    return date.toLocaleString('fr-FR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  }

  function formatDuration(seconds) {
    if (seconds < 60) return `${seconds} s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)} h`;
    return `${Math.round(seconds / 86400)} j`;
  }

  function formatRelative(date) {
    const seconds = Math.round((Date.now() - date.getTime()) / 1000);

    if (seconds < 30) return "à l'instant";
    if (seconds < 86400) return `il y a ${formatDuration(seconds)}`;

    return date.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) +
      ' ' + date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  function niceStep(rough) {
    const power = Math.pow(10, Math.floor(Math.log10(rough)));
    const fraction = rough / power;
    const step = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
    return Math.max(1, step * power);
  }


  // ==========================================================
  // CHARGEMENT
  // ==========================================================

  async function load(options) {
    const userAction = options && options.userAction;
    const requestId = ++state.requestId;
    const root = $('view-dashboard');

    if (userAction) {
      root.classList.add('is-refreshing');
    }

    try {
      const response = await fetch(`${API}/dashboard?range=${encodeURIComponent(state.range)}`, {
        cache: 'no-store'
      });

      if (!response.ok) {
        throw new Error(`Erreur API /dashboard : ${response.status}`);
      }

      const data = await response.json();

      // Une réponse plus ancienne qu'une autre déjà reçue
      // (changement de période rapide) est ignorée.
      if (requestId !== state.requestId) return;

      state.data = data;
      state.error = null;
      render();

    } catch (error) {
      if (requestId !== state.requestId) return;

      console.error('Erreur lors du chargement du dashboard :', error);
      state.error = error;
      renderAlerts();

      if (!state.data) {
        renderOverview();
      }

    } finally {
      if (requestId === state.requestId) {
        root.classList.remove('is-refreshing');
      }
    }
  }

  function render() {
    renderAlerts();
    renderOverview();
    renderKpis();
    renderLegend();
    renderChart();
    renderChartTable();
    renderEvents();
    renderServices();
    renderMeters();
  }


  // ==========================================================
  // ALERTES
  // ==========================================================

  function renderAlerts() {
    const container = $('alerts');
    const data = state.data;
    const alerts = [];

    if (state.error) {
      alerts.push(['critical', data
        ? "L'API WebMon ne répond pas. Les dernières données reçues restent affichées."
        : "L'API WebMon ne répond pas. Vérifiez que webmon-backend est démarré."]);
    }

    if (data && !data.monitor.available) {
      alerts.push(['warning',
        "Aucune donnée de webmon-monitor : le dossier runtime/ est vide ou illisible."]);

    } else if (data && data.monitor.stale) {
      alerts.push(['warning',
        `webmon-monitor n'a pas mis à jour ses données depuis ${formatDuration(data.monitor.age_seconds)}. ` +
        'Les états affichés peuvent être périmés.']);
    }

    if (data && data.history === null) {
      alerts.push(['info',
        "Historique indisponible (base de données) : seul l'état courant est affiché."]);
    }

    container.replaceChildren(...alerts.map(([level, message]) =>
      el('div', { class: `alert alert-${level}` },
        icon(level === 'critical' ? 'cross' : level === 'warning' ? 'alert' : 'info'),
        el('span', { text: message })
      )
    ));
  }


  // ==========================================================
  // SYNTHESE
  // ==========================================================

  function renderOverview() {
    const data = state.data;
    const iconBox = $('overview-icon');
    const title = $('overview-title');
    const detail = $('overview-detail');
    const pulse = $('pulse');

    let level = 'ok';

    if (!data) {
      level = 'critical';
      title.textContent = 'Données indisponibles';
      detail.textContent = "Impossible de joindre l'API WebMon.";

    } else {
      const summary = data.summary;
      const failing = data.services.filter(s => s.status === 'critical');

      if (summary.total === 0) {
        level = 'unconfigured';
        title.textContent = 'Aucun service détecté';
        detail.textContent = "webmon-monitor n'a encore découvert aucun conteneur.";

      } else if (failing.length > 0) {
        level = 'critical';
        title.textContent = `${plural(failing.length, 'service')} en panne`;

        const names = failing.slice(0, 4).map(s => s.name).join(', ');
        const more = failing.length > 4 ? ` et ${failing.length - 4} autre(s)` : '';
        detail.textContent = `${names}${more} · ${plural(summary.confirmed, 'panne confirmée', 'pannes confirmées')}`;

      } else if (summary.starting > 0) {
        level = 'starting';
        title.textContent = `${plural(summary.starting, 'service')} en démarrage`;
        detail.textContent = 'Les autres services contrôlés sont fonctionnels.';

      } else {
        title.textContent = 'Tous les services contrôlés sont fonctionnels';
        detail.textContent = summary.unconfigured > 0
          ? `${plural(summary.unconfigured, 'service')} sans contrôle fonctionnel`
          : `${plural(summary.total, 'service')} surveillé${summary.total > 1 ? 's' : ''}`;
      }
    }

    const meta = STATUS_META[level];
    iconBox.className = `overview-icon tone-${level}`;
    iconBox.replaceChildren(icon(meta.icon));
    pulse.className = `pulse-indicator tone-${level}`;

    const history = data && data.history;
    $('hero-availability').textContent = formatPercent(history ? history.availability : null);
    $('hero-range').textContent = RANGE_LABELS[state.range];
  }


  // ==========================================================
  // INDICATEURS
  // ==========================================================

  function renderKpis() {
    const data = state.data;
    const summary = data.summary;
    const counts = data.event_counts || {};
    const rangeLabel = state.range.replace('h', ' h');

    const actions = (counts.restart || 0) + (counts.reconstruction || 0);

    const tiles = [
      {
        label: 'Services surveillés',
        value: summary.total,
        note: `${summary.running} actif${summary.running > 1 ? 's' : ''}` +
          (summary.missing ? ` · ${summary.missing} absent${summary.missing > 1 ? 's' : ''}` : '')
      },
      {
        label: 'Fonctionnels',
        status: 'ok',
        value: summary.ok,
        note: summary.total ? `${formatPercent(summary.ok / summary.total)} des services` : '—'
      },
      {
        label: 'En panne',
        status: summary.critical > 0 ? 'critical' : null,
        value: summary.critical,
        note: plural(summary.confirmed, 'panne confirmée', 'pannes confirmées')
      },
      {
        label: 'Sans contrôle',
        value: summary.unconfigured,
        note: summary.starting > 0
          ? `${summary.starting} en démarrage`
          : 'Aucun contrôle détecté'
      },
      {
        label: `Pannes · ${rangeLabel}`,
        value: counts.failure || 0,
        note: plural(counts.recovered || 0, 'rétablissement')
      },
      {
        label: `Récupérations · ${rangeLabel}`,
        value: actions,
        note: `${plural(summary.incidents, 'incident')} en cours`
      }
    ];

    $('kpis').replaceChildren(...tiles.map(tile =>
      el('div', { class: 'card kpi' },
        el('p', { class: 'kpi-label' },
          tile.status ? el('span', { class: `kpi-icon tone-${tile.status}` }, icon(STATUS_META[tile.status].icon)) : null,
          tile.label
        ),
        el('p', { class: 'kpi-value', text: String(tile.value) }),
        el('p', { class: 'kpi-note', text: tile.note })
      )
    ));
  }


  // ==========================================================
  // GRAPHIQUE : ETATS DANS LE TEMPS
  // ==========================================================

  function renderLegend() {
    const summary = state.data.summary;

    $('chart-legend').replaceChildren(...STACK_ORDER.map(status =>
      el('span', { class: 'legend-item' },
        el('span', { class: `swatch fill-${status}` }),
        el('span', { text: STATUS_META[status].legend }),
        el('strong', { text: String(summary[status] || 0) })
      )
    ));

    const history = state.data.history;
    $('chart-subtitle').textContent = history
      ? `Nombre de services par état · pire état observé par tranche de ${formatDuration(history.bucket_seconds)}`
      : 'Nombre de services par état';
  }

  function topRoundedRect(x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height);

    return `M${x},${y + height}` +
      `L${x},${y + r}` +
      `Q${x},${y} ${x + r},${y}` +
      `L${x + width - r},${y}` +
      `Q${x + width},${y} ${x + width},${y + r}` +
      `L${x + width},${y + height}Z`;
  }

  function renderChart() {
    const container = $('status-chart');
    const history = state.data && state.data.history;
    const hadFocus = container.contains(document.activeElement);

    hideTooltip();

    if (!history || history.buckets.every(b => b.samples === 0)) {
      container.replaceChildren(el('p', {
        class: 'empty',
        text: history
          ? "Pas encore d'historique : les premiers points apparaissent après quelques secondes de surveillance."
          : 'Historique indisponible.'
      }));
      return;
    }

    const buckets = history.buckets;
    const width = Math.max(320, container.clientWidth || 640);
    const height = 250;
    const margin = { top: 10, right: 4, bottom: 28, left: 34 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;

    // Axe vertical : nombres entiers, graduations rondes.
    const maxTotal = Math.max(1, ...buckets.map(b => b.samples));
    const step = maxTotal <= 4 ? 1 : niceStep(maxTotal / 4);
    const yMax = Math.ceil(maxTotal / step) * step;
    const y = value => margin.top + plotHeight - (value / yMax) * plotHeight;

    const slot = plotWidth / buckets.length;
    const barWidth = Math.max(2, Math.min(24, slot - 2));

    const svg = svgEl('svg', {
      class: 'chart-svg',
      width,
      height,
      viewBox: `0 0 ${width} ${height}`,
      role: 'img',
      tabindex: '0',
      'aria-label':
        `Histogramme empilé du nombre de services par état sur la ${RANGE_LABELS[state.range]}. ` +
        'Utilisez les flèches gauche et droite pour parcourir les tranches.'
    });

    // Grille horizontale
    for (let value = 0; value <= yMax; value += step) {
      svg.append(svgEl('line', {
        class: value === 0 ? 'axis' : 'grid',
        x1: margin.left,
        x2: width - margin.right,
        y1: y(value),
        y2: y(value)
      }));

      const label = svgEl('text', {
        class: 'tick',
        x: margin.left - 8,
        y: y(value) + 4,
        'text-anchor': 'end'
      });
      label.textContent = String(value);
      svg.append(label);
    }

    // Bande de survol
    const band = svgEl('rect', {
      class: 'hover-band',
      x: 0,
      y: margin.top,
      width: slot,
      height: plotHeight,
      visibility: 'hidden'
    });
    svg.append(band);

    // Colonnes empilées
    const bars = svgEl('g', { class: 'bars' });

    buckets.forEach((bucket, index) => {
      const x = margin.left + slot * index + (slot - barWidth) / 2;
      const present = STACK_ORDER.filter(status => bucket[status] > 0);
      let accumulated = 0;

      present.forEach((status, position) => {
        const bottom = y(accumulated);
        accumulated += bucket[status];
        const top = y(accumulated);

        // Espace de 2 px entre deux segments empilés.
        const gap = position > 0 ? 2 : 0;
        const segmentHeight = bottom - top - gap;

        if (segmentHeight <= 0) return;

        const isTop = position === present.length - 1;

        bars.append(svgEl('path', {
          class: `fill-${status}`,
          d: isTop
            ? topRoundedRect(x, top, barWidth, segmentHeight, 4)
            : `M${x},${top}h${barWidth}v${segmentHeight}h${-barWidth}Z`
        }));
      });
    });

    svg.append(bars);

    // Axe horizontal : quelques heures repères
    const labelEvery = Math.max(1, Math.ceil(buckets.length / Math.max(2, Math.floor(plotWidth / 90))));

    for (let index = buckets.length - 1; index >= 0; index -= labelEvery) {
      const cx = margin.left + slot * index + slot / 2;

      if (cx < margin.left + 18) break;

      // Le dernier repère est aligné à droite pour ne pas être coupé.
      const atEdge = cx > width - margin.right - 20;

      const label = svgEl('text', {
        class: 'tick',
        x: atEdge ? width - margin.right : cx,
        y: height - 8,
        'text-anchor': atEdge ? 'end' : 'middle'
      });
      label.textContent = formatClock(buckets[index].t);
      svg.append(label);
    }

    // Interaction : survol et clavier
    function bucketAt(clientX) {
      const rect = svg.getBoundingClientRect();
      const localX = (clientX - rect.left) * (width / rect.width);
      const index = Math.floor((localX - margin.left) / slot);
      return Math.min(buckets.length - 1, Math.max(0, index));
    }

    function focusBucket(index, anchor) {
      state.chartCursor = index;
      band.setAttribute('x', margin.left + slot * index);
      band.setAttribute('visibility', 'visible');
      showTooltip(chartTooltip(buckets[index], history.bucket_seconds), anchor);
    }

    function anchorFor(index) {
      const rect = svg.getBoundingClientRect();
      const scale = rect.width / width;
      return {
        x: rect.left + (margin.left + slot * index + slot / 2) * scale,
        y: rect.top + margin.top * scale
      };
    }

    svg.addEventListener('pointermove', event => {
      focusBucket(bucketAt(event.clientX), { x: event.clientX, y: event.clientY });
    });

    svg.addEventListener('pointerleave', () => {
      band.setAttribute('visibility', 'hidden');
      hideTooltip();
    });

    svg.addEventListener('focus', () => {
      const index = state.chartCursor === null ? buckets.length - 1 : Math.min(state.chartCursor, buckets.length - 1);
      focusBucket(index, anchorFor(index));
    });

    svg.addEventListener('blur', () => {
      band.setAttribute('visibility', 'hidden');
      hideTooltip();
    });

    svg.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;

      event.preventDefault();
      const current = state.chartCursor === null ? buckets.length - 1 : state.chartCursor;
      const next = Math.min(buckets.length - 1, Math.max(0, current + (event.key === 'ArrowRight' ? 1 : -1)));
      focusBucket(next, anchorFor(next));
    });

    container.replaceChildren(svg);

    if (hadFocus) svg.focus();
  }

  function chartTooltip(bucket, bucketSeconds) {
    const title = el('p', {
      class: 'tooltip-title',
      text: `${formatClock(bucket.t)} – ${formatClock(bucket.t + bucketSeconds)}`
    });

    if (bucket.samples === 0) {
      return [title, el('p', { class: 'tooltip-note', text: 'Aucune donnée (moniteur ou backend arrêté)' })];
    }

    return [
      title,
      ...STACK_ORDER.map(status =>
        el('p', { class: 'tooltip-row' },
          el('span', { class: `line-key fill-${status}` }),
          el('strong', { text: String(bucket[status]) }),
          el('span', { text: STATUS_META[status].legend })
        )
      )
    ];
  }

  // Vue tableau du graphique (accessibilité).
  function renderChartTable() {
    const container = $('status-table');
    const history = state.data.history;

    if (!history) {
      container.replaceChildren(el('p', { class: 'muted small', text: 'Historique indisponible.' }));
      return;
    }

    const rows = history.buckets.slice().reverse().map(bucket =>
      el('tr', null,
        el('td', { text: `${formatClock(bucket.t)} – ${formatClock(bucket.t + history.bucket_seconds)}` }),
        ...STACK_ORDER.map(status =>
          el('td', { class: 'num', text: bucket.samples ? String(bucket[status]) : '—' })
        )
      )
    );

    container.replaceChildren(
      el('table', { class: 'mini-table' },
        el('thead', null,
          el('tr', null,
            el('th', { scope: 'col', text: 'Période' }),
            ...STACK_ORDER.map(status => el('th', { scope: 'col', class: 'num', text: STATUS_META[status].legend }))
          )
        ),
        el('tbody', null, rows)
      )
    );
  }


  // ==========================================================
  // INFOBULLE
  // ==========================================================

  function showTooltip(content, anchor) {
    const tooltip = $('tooltip');
    tooltip.replaceChildren(...[].concat(content));
    tooltip.classList.remove('hidden');

    const margin = 12;
    const { offsetWidth: w, offsetHeight: h } = tooltip;
    let left = anchor.x + margin;
    let top = anchor.y - h - margin;

    if (left + w > window.innerWidth - 8) left = anchor.x - w - margin;
    if (top < 8) top = anchor.y + margin;

    tooltip.style.left = `${Math.max(8, left)}px`;
    tooltip.style.top = `${top}px`;
  }

  function hideTooltip() {
    $('tooltip').classList.add('hidden');
  }


  // ==========================================================
  // EVENEMENTS
  // ==========================================================

  function renderEvents() {
    const list = $('events');
    const events = state.data.events || [];

    if (events.length === 0) {
      list.replaceChildren(el('li', { class: 'empty', text: 'Aucun événement enregistré pour le moment.' }));
      return;
    }

    list.replaceChildren(...events.map(event => {
      const date = new Date(event.ts);

      return el('li', { class: 'event' },
        el('span', { class: `event-icon tone-${event.severity}` }, icon(EVENT_ICONS[event.severity] || 'info')),
        el('div', { class: 'event-body' },
          el('p', null, el('strong', { text: event.name }), ' · ', event.message),
          el('time', {
            datetime: date.toISOString(),
            title: formatDateTime(date),
            text: formatRelative(date)
          })
        )
      );
    }));
  }


  // ==========================================================
  // TABLEAU DES SERVICES
  // ==========================================================

  function matchesFilter(service) {
    if (state.filter === 'critical' && service.status !== 'critical') return false;
    if (state.filter === 'ok' && service.status !== 'ok') return false;
    if (state.filter === 'other' && (service.status === 'ok' || service.status === 'critical')) return false;

    if (state.search) {
      const haystack = `${service.name} ${service.image || ''}`.toLowerCase();
      if (!haystack.includes(state.search)) return false;
    }

    return true;
  }

  function renderServices() {
    const data = state.data;
    const services = data.services;
    const history = data.history;

    const counts = {
      all: services.length,
      critical: services.filter(s => s.status === 'critical').length,
      ok: services.filter(s => s.status === 'ok').length
    };
    counts.other = counts.all - counts.critical - counts.ok;

    for (const button of $('status-filter').querySelectorAll('button')) {
      button.querySelector('.count').textContent = String(counts[button.dataset.filter]);
    }

    const visible = services.filter(matchesFilter);

    $('services-count').textContent = visible.length === services.length
      ? plural(services.length, 'service surveillé', 'services surveillés')
      : `${visible.length} sur ${services.length} services`;

    const body = $('services-body');

    // Conserve le focus clavier à travers l'actualisation.
    const focused = document.activeElement && document.activeElement.closest
      ? document.activeElement.closest('.service-row')
      : null;
    const focusedName = focused && body.contains(focused) ? focused.dataset.name : null;

    if (visible.length === 0) {
      body.replaceChildren(el('tr', null,
        el('td', { colspan: 8, class: 'empty', text: services.length ? 'Aucun service ne correspond au filtre.' : 'Aucun conteneur détecté.' })
      ));
      return;
    }

    const rows = [];

    for (const service of visible) {
      const expanded = state.expanded.has(service.name);
      const serviceHistory = history && history.per_service[service.name];

      rows.push(el('tr', {
        class: `service-row${expanded ? ' expanded' : ''}`,
        tabindex: '0',
        'aria-expanded': expanded ? 'true' : 'false',
        dataset: { name: service.name }
      },
        el('td', null,
          el('div', { class: 'svc-name', text: service.name }),
          el('div', { class: 'svc-sub', text: service.image || 'conteneur introuvable' })
        ),
        el('td', null, functionalCell(service)),
        el('td', null, dockerCell(service)),
        el('td', null, checkCell(service)),
        el('td', { class: 'num' }, failuresCell(service)),
        el('td', null, recoveryCell(service)),
        el('td', null, historyCell(serviceHistory, history)),
        el('td', { class: 'num availability', text: formatPercent(serviceHistory ? serviceHistory.availability : null) })
      ));

      if (expanded) {
        rows.push(el('tr', { class: 'detail-row' },
          el('td', { colspan: 8 }, detailGrid(service))
        ));
      }
    }

    body.replaceChildren(...rows);

    if (focusedName) {
      const again = [...body.querySelectorAll('.service-row')]
        .find(node => node.dataset.name === focusedName);

      if (again) again.focus();
    }
  }

  function functionalCell(service) {
    let label;

    if (service.status === 'critical') {
      label = service.failure.confirmed ? 'Panne confirmée' : 'En échec';
    }

    const reason = service.status === 'critical' && FAILURE_LABELS[service.failure.type]
      ? FAILURE_LABELS[service.failure.type]
      : null;

    return [
      statusBadge(service.status, label),
      reason ? el('div', { class: 'svc-sub', text: reason }) : null
    ];
  }

  function dockerCell(service) {
    const tone = DOCKER_STATE_CLASS[service.docker_state] || 'neutral';
    const label = service.docker_state === 'missing' ? 'absent' : service.docker_state;

    return [
      el('div', { class: 'docker-state' },
        el('span', { class: `dot tone-${tone}` }),
        el('span', { text: label })
      ),
      service.docker_status ? el('div', { class: 'svc-sub', text: service.docker_status }) : null
    ];
  }

  function checkCell(service) {
    const check = service.check;
    const source = check.source || 'none';
    let detail = null;

    if (source === 'webmon' && typeof check.heartbeat_age === 'number') {
      detail = `heartbeat ${check.heartbeat_age} s (max ${check.max_age} s)`;
    } else if (source === 'docker-healthcheck' && check.health_status) {
      detail = check.health_status;
    } else if (source === 'auto-http' && check.url) {
      detail = check.status_code ? `${check.url} → ${check.status_code}` : check.url;
    }

    return [
      el('div', { text: SOURCE_LABELS[source] || source }),
      detail ? el('div', { class: 'svc-sub mono', text: detail, title: detail }) : null
    ];
  }

  function failuresCell(service) {
    const failure = service.failure;

    if (!failure.consecutive) {
      return el('span', { class: 'muted', text: '0' });
    }

    return [
      el('div', { text: String(failure.consecutive) }),
      el('div', { class: 'svc-sub', text: `seuil ${failure.threshold}` })
    ];
  }

  function recoveryCell(service) {
    const recovery = service.recovery;
    let lastAction = null;

    if (recovery.last_action && recovery.last_action_at) {
      const when = formatRelative(new Date(recovery.last_action_at * 1000));
      const result = recovery.last_action === 'recovered'
        ? ''
        : recovery.last_result === 'failed' ? ' échoué' : ' réussi';

      lastAction = `${ACTION_LABELS[recovery.last_action] || recovery.last_action}${result} · ${when}`;
    }

    return [
      el('div', { class: 'recovery-mode' },
        el('span', { text: MODE_LABELS[recovery.mode] || recovery.mode }),
        recovery.maintenance ? el('span', { class: 'pill', text: 'maintenance' }) : null,
        recovery.incident_active ? el('span', { class: 'pill pill-critical', text: 'incident' }) : null
      ),
      lastAction ? el('div', { class: 'svc-sub', text: lastAction }) : null
    ];
  }

  function historyCell(serviceHistory, history) {
    if (!history) {
      return el('span', { class: 'muted', text: '—' });
    }

    const strip = serviceHistory ? serviceHistory.strip : history.buckets.map(() => null);

    return el('div', { class: 'strip', 'aria-hidden': 'true' },
      strip.map((status, index) =>
        el('span', { class: `cell fill-${status || 'none'}`, dataset: { i: String(index) } })
      )
    );
  }

  function detailGrid(service) {
    const check = service.check;
    const recovery = service.recovery;

    const items = [
      ['Identifiant', service.id ? service.id.slice(0, 12) : '—'],
      ['Image', service.image || '—'],
      ['Ports', service.ports || '—'],
      ['Réseaux', service.networks || '—'],
      ['Statut Docker', service.docker_status || '—'],
      ['Contrôle', SOURCE_LABELS[check.source || 'none']],
      ['URL contrôlée', check.url ? `${check.url} (${check.mode || '?'})` : '—'],
      ['Type de panne', FAILURE_LABELS[service.failure.type] || service.failure.type || '—'],
      ['Échecs consécutifs', `${service.failure.consecutive} (seuil ${service.failure.threshold})`],
      ['Décision', DECISION_LABELS[recovery.decision] || recovery.decision],
      ['Manifeste de reconstruction', recovery.manifest
        ? (recovery.captured_at ? `capturé le ${formatDateTime(new Date(recovery.captured_at))}` : 'capturé')
        : 'non capturé'],
      ['Redémarrage tenté', recovery.restart_attempted ? 'oui' : 'non'],
      ['Reconstruction tentée', recovery.reconstruction_attempted ? 'oui' : 'non'],
      ['Maintenance', recovery.maintenance ? 'oui (aucune action automatique)' : 'non']
    ];

    return el('dl', { class: 'detail-grid' },
      items.map(([label, value]) =>
        el('div', null, el('dt', { text: label }), el('dd', { text: value }))
      )
    );
  }


  // ==========================================================
  // REPARTITIONS
  // ==========================================================

  function meterList(container, entries, total) {
    const sorted = entries
      .filter(entry => entry.value > 0)
      .sort((a, b) => b.value - a.value);

    if (sorted.length === 0) {
      container.replaceChildren(el('p', { class: 'muted small', text: 'Aucun service.' }));
      return;
    }

    container.replaceChildren(...sorted.map(entry => {
      const share = total ? entry.value / total : 0;

      return el('div', { class: 'meter-row' },
        el('span', { class: 'meter-label', text: entry.label }),
        el('span', {
          class: 'meter-track',
          role: 'img',
          'aria-label': `${entry.label} : ${entry.value} sur ${total}`
        },
          el('span', { class: 'meter-fill', style: `width: ${(share * 100).toFixed(1)}%` })
        ),
        el('span', { class: 'meter-value' },
          el('strong', { text: String(entry.value) }),
          el('span', { class: 'muted', text: ` · ${formatPercent(share)}` })
        )
      );
    }));
  }

  function renderMeters() {
    const summary = state.data.summary;

    meterList(
      $('sources-meters'),
      Object.entries(summary.by_source).map(([source, value]) => ({
        label: SOURCE_LABELS[source] || source,
        value
      })),
      summary.total
    );

    meterList(
      $('modes-meters'),
      Object.entries(summary.by_mode).map(([mode, value]) => ({
        label: MODE_LABELS[mode] || mode,
        value
      })),
      summary.total
    );

    const defaultMode = MODE_LABELS[state.data.policy.default_mode] || state.data.policy.default_mode;
    $('modes-subtitle').textContent =
      `Politique par défaut : ${defaultMode}` +
      (summary.maintenance ? ` · ${plural(summary.maintenance, 'service')} en maintenance` : '');
  }


  // ==========================================================
  // INTERACTIONS
  // ==========================================================

  function setRange(range) {
    state.range = range;
    state.chartCursor = null;
    localStorage.setItem('webmon.range', range);
    syncSegmented($('range-picker'), 'range', range);
    load({ userAction: true });
  }

  function syncSegmented(group, key, value) {
    for (const button of group.querySelectorAll('button')) {
      button.setAttribute('aria-checked', button.dataset[key] === value ? 'true' : 'false');
    }
  }

  function toggleRow(row) {
    const name = row.dataset.name;

    if (state.expanded.has(name)) state.expanded.delete(name);
    else state.expanded.add(name);

    row.focus();
    renderServices();
  }

  function initInteractions() {
    $('range-picker').addEventListener('click', event => {
      const button = event.target.closest('button[data-range]');
      if (button && button.dataset.range !== state.range) setRange(button.dataset.range);
    });

    $('status-filter').addEventListener('click', event => {
      const button = event.target.closest('button[data-filter]');
      if (!button) return;

      state.filter = button.dataset.filter;
      syncSegmented($('status-filter'), 'filter', state.filter);
      if (state.data) renderServices();
    });

    $('service-search').addEventListener('input', event => {
      state.search = event.target.value.trim().toLowerCase();
      if (state.data) renderServices();
    });

    const body = $('services-body');

    body.addEventListener('click', event => {
      const row = event.target.closest('.service-row');
      if (row) toggleRow(row);
    });

    body.addEventListener('keydown', event => {
      const row = event.target.closest('.service-row');
      if (row && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        toggleRow(row);
      }
    });

    // Infobulle sur les cases d'historique de chaque service
    body.addEventListener('pointerover', event => {
      const cell = event.target.closest('.strip .cell');
      if (!cell || !state.data || !state.data.history) return;

      const history = state.data.history;
      const bucket = history.buckets[Number(cell.dataset.i)];
      const row = cell.closest('.service-row');
      const serviceHistory = history.per_service[row.dataset.name];
      const status = serviceHistory ? serviceHistory.strip[Number(cell.dataset.i)] : null;
      const rect = cell.getBoundingClientRect();

      showTooltip([
        el('p', { class: 'tooltip-title', text: `${formatClock(bucket.t)} – ${formatClock(bucket.t + history.bucket_seconds)}` }),
        el('p', { class: 'tooltip-row' },
          el('span', { class: `line-key fill-${status || 'none'}` }),
          el('strong', { text: status ? STATUS_META[status].label : 'Aucune donnée' }),
          el('span', { text: row.dataset.name })
        )
      ], { x: rect.left + rect.width / 2, y: rect.top });
    });

    body.addEventListener('pointerout', event => {
      if (event.target.closest('.strip .cell')) hideTooltip();
    });

    // Redessine le graphique quand sa largeur change.
    let resizeFrame = null;
    let lastWidth = 0;

    new ResizeObserver(entries => {
      const width = Math.round(entries[0].contentRect.width);
      if (width === lastWidth || !state.data) return;

      lastWidth = width;
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(renderChart);
    }).observe($('status-chart'));

    // Liens vers les outils de supervision sur le même hôte.
    for (const link of document.querySelectorAll('.external-links a[data-port]')) {
      link.href = `${location.protocol}//${location.hostname}:${link.dataset.port}${link.dataset.path || '/'}`;
    }

    syncSegmented($('range-picker'), 'range', state.range);
    syncSegmented($('status-filter'), 'filter', state.filter);
  }


  // ==========================================================
  // DEMARRAGE
  // ==========================================================

  function isVisible() {
    return !document.hidden && !$('view-dashboard').classList.contains('hidden');
  }

  initInteractions();
  load();

  setInterval(() => {
    if (isVisible()) load();
  }, REFRESH_MS);

  // Actualisation immédiate au retour sur l'onglet.
  document.addEventListener('visibilitychange', () => {
    if (isVisible()) load();
  });

  window.addEventListener('webmon:view', event => {
    if (event.detail === 'dashboard') load();
  });
})();
