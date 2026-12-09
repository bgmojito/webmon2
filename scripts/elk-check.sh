#!/bin/sh

# ============================================================
# WebMon - Validation de la chaîne ELK
# ============================================================
#
# Vérifie de bout en bout :
#   conteneurs -> Elasticsearch -> index -> champs extraits
#   par Logstash -> objets Kibana
#
# et affiche les chiffres utiles au rapport de validation.
#
#   make elk-check
# ============================================================

set -u

FAILED=0

ok()   { printf '  [OK]  %s\n' "$1"; }
ko()   { printf '  [KO]  %s\n' "$1"; FAILED=1; }
info() { printf '        %s\n' "$1"; }

# Elasticsearch n'est pas publié sur l'hôte :
# on l'interroge depuis son conteneur.
es() {
    docker exec webmon-elasticsearch curl -fsS "http://localhost:9200$1" 2>/dev/null
}

# Nombre de documents pour une requête Lucene (déjà encodée).
count() {
    RESULT="$(es "/webmon-logs-*/_count?q=$1" | sed -n 's/.*"count":\([0-9]*\).*/\1/p')"
    echo "${RESULT:-0}"
}


# ------------------------------------------------------------
# 1. Conteneurs
# ------------------------------------------------------------

echo "1. Conteneurs"

for CONTAINER in webmon-elasticsearch webmon-logstash webmon-filebeat webmon-kibana; do
    STATE="$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null || echo absent)"

    if [ "$STATE" = "running" ]; then
        ok "$CONTAINER : running"
    else
        ko "$CONTAINER : $STATE (make elk-start)"
    fi
done

SETUP="$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' webmon-kibana-setup 2>/dev/null || echo absent)"

case "$SETUP" in
    "exited 0") ok "webmon-kibana-setup : import Kibana réussi" ;;
    running*)   info "webmon-kibana-setup : import en cours..." ;;
    *)          ko "webmon-kibana-setup : $SETUP (docker logs webmon-kibana-setup)" ;;
esac


# ------------------------------------------------------------
# 2. Elasticsearch
# ------------------------------------------------------------

echo
echo "2. Elasticsearch"

HEALTH="$(es /_cluster/health | sed -n 's/.*"status":"\([a-z]*\)".*/\1/p')"

case "$HEALTH" in
    green|yellow) ok "cluster : $HEALTH" ;;
    *)            ko "cluster : ${HEALTH:-injoignable}" ;;
esac

TOTAL="$(count '*')"

if [ "$TOTAL" -gt 0 ]; then
    ok "index webmon-logs-* : $TOTAL logs"
else
    ko "index webmon-logs-* vide (docker logs webmon-filebeat / webmon-logstash)"
fi


# ------------------------------------------------------------
# 3. Champs extraits par Logstash
# ------------------------------------------------------------

echo
echo "3. Traitement Logstash"

HTTP="$(count 'event_type:http')"

if [ "$HTTP" -gt 0 ]; then
    ok "requêtes HTTP Nginx reconnues : $HTTP"
else
    ko "aucune requête HTTP reconnue (Nginx reconstruit avec les logs JSON ? make elk-start)"
fi

info "erreurs 404           : $(count 'event_type:http%20AND%20status:404')"
info "erreurs 5xx           : $(count 'event_type:http%20AND%20status:%3E%3D500')"
info "logs INFO             : $(count 'level:INFO')"
info "logs WARNING          : $(count 'level:WARNING')"
info "logs ERROR            : $(count 'level:ERROR')"
info "actions de réparation : $(count 'event_type:recovery')"

for SERVICE in webmon-nginx webmon-backend webmon-postgres webmon-monitor; do
    info "logs de $SERVICE : $(count "service_name:$SERVICE")"
done


# ------------------------------------------------------------
# 4. Kibana
# ------------------------------------------------------------

echo
echo "4. Kibana"

if docker exec webmon-kibana curl -fs -o /dev/null \
    http://localhost:5601/api/saved_objects/dashboard/webmon-elk-dashboard 2>/dev/null
then
    ok "dashboard « WebMon - Logs (ELK) » présent"
else
    ko "dashboard absent (docker compose --profile elk up kibana-setup)"
fi

echo

if [ "$FAILED" -eq 0 ]; then
    echo "Chaîne ELK opérationnelle."
else
    echo "Des contrôles ont échoué : voir docs/ELK.md, section Dépannage."
fi

exit "$FAILED"
