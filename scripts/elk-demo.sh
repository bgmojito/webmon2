#!/bin/sh

# ============================================================
# WebMon - Scénarios de démonstration pour les dashboards ELK
# ============================================================
#
# Génère des logs reconnaissables dans Kibana :
#
# 1. Trafic normal       -> requêtes HTTP 200        (INFO)
# 2. Pages inexistantes  -> erreurs HTTP 404         (WARNING)
# 3. Panne de PostgreSQL -> erreurs HTTP 500 + logs  (ERROR)
#
#   make elk-demo
#   SKIP_OUTAGE=1 make elk-demo        sans arrêter PostgreSQL
#   BASE_URL=http://1.2.3.4 make elk-demo
# ============================================================

set -u

BASE_URL="${BASE_URL:-http://localhost}"
OUTAGE_SECONDS="${OUTAGE_SECONDS:-20}"

# Envoie une requête et affiche son code HTTP.
hit() {
    curl -s -o /dev/null --max-time 10 -w '%{http_code}\n' "$BASE_URL$1"
}

echo "Cible : $BASE_URL"
echo


# ------------------------------------------------------------
# 1. Trafic normal
# ------------------------------------------------------------

echo "1/3 Trafic normal (60 requêtes)..."

for i in $(seq 1 20); do
    hit / >/dev/null
    hit /api/containers >/dev/null
    hit "/api/dashboard?range=1h" >/dev/null
done


# ------------------------------------------------------------
# 2. Pages inexistantes
# ------------------------------------------------------------

echo "2/3 Pages inexistantes (30 requêtes)..."

for i in $(seq 1 15); do
    hit "/page-inexistante-$i" >/dev/null
    hit /api/route-inconnue >/dev/null
done


# ------------------------------------------------------------
# 3. Panne de la base de données
# ------------------------------------------------------------

if [ "${SKIP_OUTAGE:-0}" = "1" ]; then
    echo "3/3 Panne de PostgreSQL : ignorée (SKIP_OUTAGE=1)."

else
    echo "3/3 Panne simulée : arrêt de webmon-postgres pendant ${OUTAGE_SECONDS} s..."

    # PostgreSQL est redémarré même si le script est interrompu.
    trap 'docker start webmon-postgres >/dev/null' EXIT INT TERM

    docker stop webmon-postgres >/dev/null

    END=$(( $(date +%s) + OUTAGE_SECONDS ))

    echo "    Codes HTTP obtenus sur /api/tasks pendant la panne :"

    while [ "$(date +%s)" -lt "$END" ]; do
        hit /api/tasks
        sleep 1
    done | sort | uniq -c | sed 's/^/    /'

    docker start webmon-postgres >/dev/null
    trap - EXIT INT TERM

    echo "    PostgreSQL redémarré."
fi

echo
echo "Terminé. Les logs arrivent dans Elasticsearch en quelques secondes."
echo "Kibana : http://<hôte>:5601 > Dashboards > WebMon - Logs (ELK)"
echo "Vérification : make elk-check"
