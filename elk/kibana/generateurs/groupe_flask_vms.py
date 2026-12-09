"""Génère le dashboard Kibana pour l'ELK du groupe (index flask-logs-*,
all-vms-logs-*, vm2-logs-*).

Les logs y sont stockés bruts dans `message` : les champs utiles sont
extraits à la lecture par des runtime fields définis dans les data views.
Aucune modification de Logstash ni réindexation nécessaire.
"""
import json
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else "elk/kibana/groupe-flask-vms.ndjson"
FLASK = "groupe-flask-logs"
VMS = "groupe-vms-logs"
LEVEL_COLORS = {"ERROR": "#dc3c3d", "WARNING": "#fbb315", "INFO": "#338ced"}

objects = []


def j(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


# ------------------------------------------------------------
# Scripts Painless des runtime fields
# ------------------------------------------------------------

# Ligne Flask : {"timestamp": ..., "level": "INFO", "service": "flask-app",
#   "message": "{\"method\": \"GET\", \"path\": \"/\", \"status\": 200, ...}"}
# On retire les \" du JSON imbriqué pour lire toutes les clés de la même façon.
FLASK_PRELUDE = """
def src = params['_source'];
if (src == null || src['message'] == null) { return; }
String s = src['message'].toString().replace('\\\\"', '"');
"""


def flask_string(key):
    return FLASK_PRELUDE + f"""
String key = '"{key}":';
int k = s.indexOf(key);
if (k < 0) {{ return; }}
int start = k + key.length();
int q1 = s.indexOf('"', start);
if (q1 < 0 || q1 > start + 2) {{ return; }}
int q2 = s.indexOf('"', q1 + 1);
if (q2 > q1) {{ emit(s.substring(q1 + 1, q2)); }}
"""


def flask_number(key, parser):
    return FLASK_PRELUDE + f"""
String key = '"{key}":';
int k = s.indexOf(key);
if (k < 0) {{ return; }}
int start = k + key.length();
int end = s.length();
int c1 = s.indexOf(',', start);
if (c1 >= 0 && c1 < end) {{ end = c1; }}
int c2 = s.indexOf('}}', start);
if (c2 >= 0 && c2 < end) {{ end = c2; }}
try {{
  emit({parser}(s.substring(start, end).trim()));
}} catch (Exception x) {{
  return;
}}
"""


FLASK_LEVEL = FLASK_PRELUDE + """
String lvl = 'INFO';
String key = '"level":';
int k = s.indexOf(key);
if (k >= 0) {
  int q1 = s.indexOf('"', k + key.length());
  int q2 = q1 >= 0 ? s.indexOf('"', q1 + 1) : -1;
  if (q2 > q1) { lvl = s.substring(q1 + 1, q2).trim().toUpperCase(); }
}
if (lvl == 'WARN') { lvl = 'WARNING'; }
if (lvl == 'CRITICAL' || lvl == 'FATAL') { lvl = 'ERROR'; }
if (lvl != 'ERROR' && lvl != 'WARNING') { lvl = 'INFO'; }
String sk = '"status":';
int i = s.indexOf(sk);
if (i >= 0) {
  int start = i + sk.length();
  int end = s.length();
  int c1 = s.indexOf(',', start);
  if (c1 >= 0 && c1 < end) { end = c1; }
  int c2 = s.indexOf('}', start);
  if (c2 >= 0 && c2 < end) { end = c2; }
  long st = 0;
  try {
    st = Long.parseLong(s.substring(start, end).trim());
  } catch (Exception x) {
    st = 0;
  }
  if (st >= 500) { lvl = 'ERROR'; }
  else if (st >= 400 && lvl == 'INFO') { lvl = 'WARNING'; }
}
emit(lvl);
"""

FLASK_EVENT_TYPE = FLASK_PRELUDE + """
if (s.indexOf('"status":') >= 0) { emit('http'); } else { emit('application'); }
"""

VMS_HOST = """
def src = params['_source'];
if (src == null) { return; }
def h = src['host'];
if (h instanceof Map && h['name'] != null) { emit(h['name'].toString()); return; }
if (src['host.name'] != null) { emit(src['host.name'].toString()); return; }
if (src['source_vm'] != null) { emit(src['source_vm'].toString()); }
"""

VMS_FILE = """
def src = params['_source'];
if (src == null) { return; }
def l = src['log'];
if (l instanceof Map && l['file'] instanceof Map && l['file']['path'] != null) {
  emit(l['file']['path'].toString());
  return;
}
if (src['log.file.path'] != null) { emit(src['log.file.path'].toString()); }
"""

# Syslog : "<date> <hôte> <programme>[pid]: message" ; sinon nom du fichier.
VMS_PROGRAM = """
def src = params['_source'];
if (src == null || src['message'] == null) { return; }
String s = src['message'].toString();
int a = s.indexOf(' ');
int b = a >= 0 ? s.indexOf(' ', a + 1) : -1;
int c = b >= 0 ? s.indexOf(' ', b + 1) : -1;
if (b > 0 && c > b) {
  String t = s.substring(b + 1, c);
  if (t.endsWith(':')) {
    t = t.substring(0, t.length() - 1);
    int p = t.indexOf('[');
    if (p > 0) { t = t.substring(0, p); }
    if (t.length() > 0) { emit(t); return; }
  }
}
def l = src['log'];
if (l instanceof Map && l['file'] instanceof Map && l['file']['path'] != null) {
  String path = l['file']['path'].toString();
  String name = path.substring(path.lastIndexOf('/') + 1);
  if (name.endsWith('.log')) { name = name.substring(0, name.length() - 4); }
  emit(name);
}
"""

VMS_LEVEL = """
def src = params['_source'];
if (src == null || src['message'] == null) { return; }
String lower = src['message'].toString().toLowerCase();
String lvl = 'INFO';
String key = '"log.level":"';
int k = lower.indexOf(key);
if (k >= 0) {
  int q = lower.indexOf('"', k + key.length());
  if (q > k + key.length()) { lvl = lower.substring(k + key.length(), q).toUpperCase(); }
  if (lvl == 'WARN') { lvl = 'WARNING'; }
  if (lvl == 'CRITICAL' || lvl == 'FATAL') { lvl = 'ERROR'; }
  if (lvl != 'ERROR' && lvl != 'WARNING') { lvl = 'INFO'; }
} else if (lower.contains('error') || lower.contains('fail') || lower.contains('critical')
    || lower.contains('panic') || lower.contains('denied') || lower.contains('segfault')) {
  lvl = 'ERROR';
} else if (lower.contains('warn')) {
  lvl = 'WARNING';
}
emit(lvl);
"""

FLASK_FIELDS = {
    "level": ("keyword", FLASK_LEVEL),
    "event_type": ("keyword", FLASK_EVENT_TYPE),
    "service": ("keyword", flask_string("service")),
    "method": ("keyword", flask_string("method")),
    "path": ("keyword", flask_string("path")),
    "client_ip": ("keyword", flask_string("ip")),
    "status": ("long", flask_number("status", "Long.parseLong")),
    "response_time": ("double", flask_number("response_time", "Double.parseDouble")),
}

VMS_FIELDS = {
    "vm": ("keyword", VMS_HOST),
    "log_file": ("keyword", VMS_FILE),
    "program": ("keyword", VMS_PROGRAM),
    "level": ("keyword", VMS_LEVEL),
}

SCRIPTS = {"flask": FLASK_FIELDS, "vms": VMS_FIELDS}


def data_view(view_id, name, title, fields, labels):
    runtime = {field: {"type": kind, "script": {"source": source.strip()}} for field, (kind, source) in fields.items()}
    objects.append({
        "attributes": {
            "fieldAttrs": j({field: {"customLabel": label} for field, label in labels.items()}),
            "fieldFormatMap": "{}",
            "fields": "[]",
            "name": name,
            "runtimeFieldMap": j(runtime),
            "sourceFilters": "[]",
            "timeFieldName": "@timestamp",
            "title": title,
        },
        "coreMigrationVersion": "8.8.0",
        "id": view_id,
        "references": [],
        "type": "index-pattern",
        "typeMigrationVersion": "8.0.0",
    })


data_view(FLASK, "Flask - logs applicatifs", "flask-logs-*", FLASK_FIELDS, {
    "level": "Niveau", "status": "Code HTTP", "method": "Méthode", "path": "Route",
    "client_ip": "Adresse IP", "response_time": "Temps de réponse (s)", "event_type": "Type",
    "service": "Service",
})
data_view(VMS, "VMs - logs système", "all-vms-logs-*,vm2-logs-*", VMS_FIELDS, {
    "vm": "VM", "log_file": "Fichier", "program": "Programme", "level": "Niveau",
})


# ------------------------------------------------------------
# Briques de visualisation (format 7.10, migré par Kibana)
# ------------------------------------------------------------

def search_source(query, with_index=True):
    source = {"query": {"query": query, "language": "kuery"}, "filter": []}
    if with_index:
        source["indexRefName"] = "kibanaSavedObjectMeta.searchSourceJSON.index"
    return j(source)


def index_ref(view_id):
    return [{"id": view_id, "name": "kibanaSavedObjectMeta.searchSourceJSON.index", "type": "index-pattern"}]


def count(agg_id="1", label=None):
    params = {"customLabel": label} if label else {}
    return {"id": agg_id, "enabled": True, "type": "count", "params": params, "schema": "metric"}


def field_metric(agg_id, kind, field, label):
    return {"id": agg_id, "enabled": True, "type": kind, "params": {"field": field, "customLabel": label}, "schema": "metric"}


def terms(agg_id, field, schema, size=10, order_by="1", label=None):
    params = {
        "field": field, "orderBy": order_by, "order": "desc", "size": size,
        "otherBucket": False, "otherBucketLabel": "Autres",
        "missingBucket": False, "missingBucketLabel": "Absent",
    }
    if label:
        params["customLabel"] = label
    return {"id": agg_id, "enabled": True, "type": "terms", "params": params, "schema": schema}


def date_histogram(agg_id="2"):
    return {"id": agg_id, "enabled": True, "type": "date_histogram", "schema": "segment", "params": {
        "field": "@timestamp", "useNormalizedEsInterval": True, "scaleMetricValues": False,
        "interval": "auto", "drop_partials": False, "min_doc_count": 1, "extended_bounds": {},
    }}


def visualization(vis_id, view_id, title, vis_type, aggs, params, query, ui_state=None):
    objects.append({
        "attributes": {
            "description": "",
            "kibanaSavedObjectMeta": {"searchSourceJSON": search_source(query, view_id is not None)},
            "title": title,
            "uiStateJSON": j(ui_state or {}),
            "version": 1,
            "visState": j({"title": title, "type": vis_type, "aggs": aggs, "params": params}),
        },
        "id": vis_id,
        "migrationVersion": {"visualization": "7.10.0"},
        "references": index_ref(view_id) if view_id else [],
        "type": "visualization",
    })
    return vis_id


def markdown(vis_id, title, text):
    return visualization(vis_id, None, title, "markdown", [],
                         {"fontSize": 12, "openLinksInNewTab": False, "markdown": text}, "")


def metric(vis_id, view_id, title, query, agg):
    return visualization(vis_id, view_id, title, "metric", [agg], {
        "addTooltip": True, "addLegend": False, "type": "metric",
        "metric": {
            "percentageMode": False, "useRanges": False, "colorSchema": "Green to Red",
            "metricColorMode": "None", "colorsRange": [{"from": 0, "to": 10000}],
            "labels": {"show": True}, "invertColors": False,
            "style": {"bgFill": "#000", "bgColor": False, "labelColor": False, "subText": "", "fontSize": 48},
        },
    }, query)


def xy_params(chart_type, series, value_title, horizontal=False, stacked=True):
    category_axis = {
        "id": "CategoryAxis-1", "type": "category", "position": "left" if horizontal else "bottom",
        "show": True, "style": {}, "scale": {"type": "linear"},
        "labels": {"show": True, "filter": not horizontal, "truncate": 200 if horizontal else 100}, "title": {},
    }
    value_axis = {
        "id": "ValueAxis-1", "name": "LeftAxis-1", "type": "value", "position": "bottom" if horizontal else "left",
        "show": True, "style": {}, "scale": {"type": "linear", "mode": "normal"},
        "labels": {"show": True, "rotate": 0, "filter": horizontal, "truncate": 100},
        "title": {"text": value_title},
    }
    return {
        "type": chart_type, "grid": {"categoryLines": False},
        "categoryAxes": [category_axis], "valueAxes": [value_axis],
        "seriesParams": [{
            "show": True, "type": "line" if chart_type == "line" else "histogram",
            "mode": "stacked" if stacked else "normal",
            "data": {"label": label, "id": agg_id}, "valueAxis": "ValueAxis-1",
            "drawLinesBetweenPoints": True, "lineWidth": 2, "interpolate": "linear", "showCircles": True,
        } for agg_id, label in series],
        "addTooltip": True, "addLegend": True, "legendPosition": "right", "times": [],
        "addTimeMarker": False, "labels": {"show": False},
        "thresholdLine": {"show": False, "value": 10, "width": 1, "style": "full", "color": "#E7664C"},
    }


def pie_params():
    return {"type": "pie", "addTooltip": True, "addLegend": True, "legendPosition": "right", "isDonut": True,
            "labels": {"show": True, "values": True, "last_level": True, "truncate": 100}}


def table(vis_id, view_id, title, aggs, query, per_page=10):
    return visualization(vis_id, view_id, title, "table", aggs, {
        "perPage": per_page, "showPartialRows": False, "showMetricsAtAllLevels": False,
        "sort": {"columnIndex": None, "direction": None},
        "showTotal": False, "totalFunc": "sum", "percentageCol": "",
    }, query)


def saved_search(search_id, view_id, title, query, columns, description):
    objects.append({
        "attributes": {
            "columns": columns,
            "description": description,
            "hits": 0,
            "kibanaSavedObjectMeta": {"searchSourceJSON": j({
                "highlightAll": True, "version": True,
                "query": {"query": query, "language": "kuery"},
                "filter": [],
                "indexRefName": "kibanaSavedObjectMeta.searchSourceJSON.index",
            })},
            "sort": [["@timestamp", "desc"]],
            "title": title,
            "version": 1,
        },
        "id": search_id,
        "migrationVersion": {"search": "7.9.3"},
        "references": index_ref(view_id),
        "type": "search",
    })
    return search_id


# ------------------------------------------------------------
# Panneaux
# ------------------------------------------------------------

panels = []  # (id, type, x, y, w, h)
V = "visualization"

# --- Application Flask ---
panels.append((markdown("groupe-md-flask", "Application Flask",
                        "### Application Flask\nLogs de l'application (`flask-logs-*`) : trafic HTTP, erreurs, "
                        "niveaux et temps de réponse."), V, 0, 0, 48, 4))

panels.append((metric("groupe-vis-requests", FLASK, "Requêtes HTTP", "event_type:http",
                      count(label="Requêtes HTTP")), V, 0, 4, 12, 7))
panels.append((metric("groupe-vis-5xx", FLASK, "Erreurs serveur (5xx)", "status >= 500",
                      count(label="Erreurs 5xx")), V, 12, 4, 12, 7))
panels.append((metric("groupe-vis-404", FLASK, "Pages introuvables (404)", "status:404",
                      count(label="Erreurs 404")), V, 24, 4, 12, 7))
panels.append((metric("groupe-vis-errors", FLASK, "Logs de niveau ERROR", "level:ERROR",
                      count(label="Logs ERROR")), V, 36, 4, 12, 7))

panels.append((visualization(
    "groupe-vis-levels-time", FLASK, "Évolution des logs par niveau", "histogram",
    [count(label="Nombre de logs"), date_histogram(), terms("3", "level", "group", size=3, label="Niveau")],
    xy_params("histogram", [("1", "Nombre de logs")], "Nombre de logs"),
    "", ui_state={"vis": {"colors": LEVEL_COLORS}},
), V, 0, 11, 32, 14))

panels.append((visualization(
    "groupe-vis-levels", FLASK, "Répartition INFO / WARNING / ERROR", "pie",
    [count(), terms("2", "level", "segment", size=3, label="Niveau")],
    pie_params(), "", ui_state={"vis": {"colors": LEVEL_COLORS}},
), V, 32, 11, 16, 14))

panels.append((visualization(
    "groupe-vis-response-time", FLASK, "Temps de réponse HTTP (secondes)", "line",
    [field_metric("1", "avg", "response_time", "Temps moyen"),
     field_metric("3", "max", "response_time", "Temps maximum"),
     date_histogram()],
    xy_params("line", [("1", "Temps moyen"), ("3", "Temps maximum")], "Secondes", stacked=False),
    "event_type:http",
), V, 0, 25, 24, 14))

panels.append((table(
    "groupe-vis-slow", FLASK, "Requêtes les plus lentes",
    [field_metric("1", "max", "response_time", "Temps max (s)"),
     field_metric("3", "avg", "response_time", "Temps moyen (s)"),
     count("4", "Requêtes"),
     terms("2", "path", "bucket", size=10, label="Route")],
    "event_type:http",
), V, 24, 25, 24, 14))

panels.append((table(
    "groupe-vis-error-ips", FLASK, "Adresses IP générant le plus d'erreurs",
    [count(label="Erreurs"), terms("2", "client_ip", "bucket", size=10, label="Adresse IP")],
    "status >= 400",
), V, 0, 39, 16, 14))

panels.append((visualization(
    "groupe-vis-status", FLASK, "Codes HTTP", "pie",
    [count(), terms("2", "status", "segment", size=10, label="Code HTTP")],
    pie_params(), "event_type:http",
), V, 16, 39, 16, 14))

panels.append((table(
    "groupe-vis-routes", FLASK, "Routes les plus appelées",
    [count(label="Requêtes"),
     terms("2", "path", "bucket", size=15, label="Route"),
     terms("3", "status", "bucket", size=5, label="Code HTTP")],
    "event_type:http",
), V, 32, 39, 16, 14))

panels.append((saved_search(
    "groupe-search-flask-errors", FLASK, "Flask - Journal des erreurs",
    "level:ERROR or level:WARNING", ["level", "status", "path", "client_ip", "message"],
    "Logs WARNING et ERROR de l'application Flask, les plus récents en premier.",
), "search", 0, 53, 48, 14))

# --- Machines virtuelles ---
panels.append((markdown("groupe-md-vms", "Machines virtuelles",
                        "### Machines virtuelles\nLogs système collectés sur les VM "
                        "(`all-vms-logs-*`, `vm2-logs-*`)."), V, 0, 67, 48, 4))

panels.append((metric("groupe-vis-vm-total", VMS, "Logs système", "",
                      count(label="Logs système")), V, 0, 71, 16, 7))
panels.append((metric("groupe-vis-vm-errors", VMS, "Erreurs système", "level:ERROR",
                      count(label="Logs ERROR")), V, 16, 71, 16, 7))
panels.append((metric("groupe-vis-vm-count", VMS, "VM surveillées", "",
                      {"id": "1", "enabled": True, "type": "cardinality",
                       "params": {"field": "vm", "customLabel": "VM"}, "schema": "metric"}), V, 32, 71, 16, 7))

panels.append((visualization(
    "groupe-vis-vm-time", VMS, "Logs système par VM", "histogram",
    [count(label="Nombre de logs"), date_histogram(), terms("3", "vm", "group", size=10, label="VM")],
    xy_params("histogram", [("1", "Nombre de logs")], "Nombre de logs"), "",
), V, 0, 78, 32, 14))

panels.append((visualization(
    "groupe-vis-vm-levels", VMS, "Niveaux par VM", "horizontal_bar",
    [count(label="Nombre de logs"),
     terms("2", "vm", "segment", size=10, label="VM"),
     terms("3", "level", "group", size=3, label="Niveau")],
    xy_params("histogram", [("1", "Nombre de logs")], "Nombre de logs", horizontal=True),
    "", ui_state={"vis": {"colors": LEVEL_COLORS}},
), V, 32, 78, 16, 14))

panels.append((table(
    "groupe-vis-vm-programs", VMS, "Programmes les plus bavards",
    [count(label="Logs"),
     terms("2", "program", "bucket", size=15, label="Programme"),
     terms("3", "vm", "bucket", size=10, label="VM")],
    "",
), V, 0, 92, 24, 14))

panels.append((table(
    "groupe-vis-vm-errors-programs", VMS, "Programmes en erreur",
    [count(label="Erreurs"),
     terms("2", "program", "bucket", size=15, label="Programme"),
     terms("3", "vm", "bucket", size=10, label="VM")],
    "level:ERROR",
), V, 24, 92, 24, 14))

panels.append((saved_search(
    "groupe-search-vm-errors", VMS, "VMs - Journal des erreurs système",
    "level:ERROR", ["vm", "program", "log_file", "message"],
    "Logs système de niveau ERROR, les plus récents en premier.",
), "search", 0, 106, 48, 14))


# ------------------------------------------------------------
# Dashboard
# ------------------------------------------------------------

panels_json = []
references = []

for index, (obj_id, obj_type, x, y, w, h) in enumerate(panels):
    panel_index = str(index + 1)
    panels_json.append({
        "version": "7.10.0",
        "gridData": {"x": x, "y": y, "w": w, "h": h, "i": panel_index},
        "panelIndex": panel_index,
        "embeddableConfig": {},
        "panelRefName": f"panel_{index}",
    })
    references.append({"id": obj_id, "name": f"panel_{index}", "type": obj_type})

objects.append({
    "attributes": {
        "description": "Logs centralisés du projet : application Flask (trafic, erreurs, temps de réponse) "
                       "et logs système des VM.",
        "hits": 0,
        "kibanaSavedObjectMeta": {"searchSourceJSON": j({"query": {"query": "", "language": "kuery"}, "filter": []})},
        "optionsJSON": j({"hidePanelTitles": False, "useMargins": True}),
        "panelsJSON": j(panels_json),
        "refreshInterval": {"pause": False, "value": 30000},
        "timeFrom": "now-7d",
        "timeRestore": True,
        "timeTo": "now",
        "title": "Projet ELK - Application Flask et VMs",
        "version": 1,
    },
    "id": "groupe-elk-dashboard",
    "migrationVersion": {"dashboard": "7.9.3"},
    "references": references,
    "type": "dashboard",
})

with open(OUT, "w", encoding="utf-8") as handle:
    for obj in objects:
        handle.write(j(obj) + "\n")

print(f"{len(objects)} objets écrits dans {OUT}")
