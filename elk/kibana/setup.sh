#!/bin/sh

# ============================================================
# WebMon - Import automatique des objets Kibana
# ============================================================
#
# Lancé par le conteneur webmon-kibana-setup quand Kibana est
# prêt. Importe depuis webmon-logs.ndjson :
# - la data view "webmon-logs-*"
# - les visualisations
# - la recherche "WebMon - Journal des erreurs"
# - le dashboard "WebMon - Logs (ELK)"
#
# L'import écrase les objets existants : relancer ce conteneur
# remet le dashboard dans l'état du fichier.
#
#   docker compose --profile elk up kibana-setup
# ============================================================

set -u

KIBANA_URL="${KIBANA_URL:-http://kibana:5601}"
OBJECTS_FILE="${OBJECTS_FILE:-/setup/webmon-logs.ndjson}"
MAX_ATTEMPTS=30

echo "Import des objets Kibana depuis $OBJECTS_FILE..."

attempt=1

while :; do
    if curl -fsS -X POST "$KIBANA_URL/api/saved_objects/_import?overwrite=true" \
        -H "kbn-xsrf: true" \
        --form "file=@$OBJECTS_FILE" \
        -o /tmp/import.json
    then
        break
    fi

    if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
        echo "Kibana ne répond pas : import abandonné." >&2
        exit 1
    fi

    echo "Kibana pas encore prêt (tentative $attempt/$MAX_ATTEMPTS)..."
    attempt=$((attempt + 1))
    sleep 10
done

cat /tmp/import.json
echo

if ! grep -q '"success":true' /tmp/import.json; then
    echo "Import incomplet : voir les erreurs ci-dessus." >&2
    exit 1
fi

# Data view par défaut dans Discover (non bloquant).
if curl -fsS -X POST "$KIBANA_URL/api/data_views/default" \
    -H "kbn-xsrf: true" \
    -H "Content-Type: application/json" \
    -d '{"data_view_id":"webmon-logs","force":true}' \
    -o /dev/null
then
    echo "Data view par défaut : webmon-logs-*"
fi

echo "OK : Kibana > Dashboards > WebMon - Logs (ELK)"
