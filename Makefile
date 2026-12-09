HOST_IP := 81.249.188.129

.PHONY: help start stop restart logs ps build clean status \
        backup restore chaos stress health rebuild \
        elk-start elk-stop elk-logs elk-check elk-demo

# === Aide par défaut ===
help:
	@echo ""
	@echo "WebMon - Commandes disponibles :"
	@echo ""
	@echo "  make start         Démarre toute la stack"
	@echo "  make stop          Arrête la stack"
	@echo "  make restart       Redémarre la stack"
	@echo "  make logs          Affiche les logs en temps réel"
	@echo "  make ps            Liste les conteneurs et leur état"
	@echo "  make status        Statut détaillé des services"
	@echo "  make health        Vérifie la santé de chaque endpoint"
	@echo "  make clean         Arrête tout et supprime les volumes"
	@echo "  make build         Rebuild les images"
	@echo "  make rebuild S=X   Rebuild un seul service (ex: make rebuild S=backend)"
	@echo ""
	@echo "  make backup        Sauvegarde Postgres"
	@echo "  make restore       Restaure la dernière sauvegarde"
	@echo "  make chaos         Tue un conteneur au hasard"
	@echo "  make stress        Génère 30s de charge CPU"
	@echo ""
	@echo "  make elk-start     Démarre la stack + ELK (Kibana sur :5601)"
	@echo "  make elk-demo      Joue les scénarios de démo (trafic, 404, panne)"
	@echo "  make elk-check     Valide la chaîne ELK de bout en bout"
	@echo "  make elk-logs      Logs d'Elasticsearch, Logstash, Filebeat, Kibana"
	@echo "  make elk-stop      Arrête uniquement les conteneurs ELK"
	@echo ""

# === Lifecycle ===
start:
	docker compose up -d --build
	@echo ""
	@echo "✅ Stack démarrée"
	@echo ""
	@echo "🌐 App          : http://$(HOST_IP)"
	@echo "📊 Grafana      : http://$(HOST_IP):3000 (admin/admin)"
	@echo "📈 Prometheus   : http://$(HOST_IP):9090"
	@echo "📦 cAdvisor     : http://$(HOST_IP):8080"
	@echo ""

stop:
	docker compose stop

restart: stop start

clean:
	docker compose --profile elk down -v
	@echo "✅ Stack arrêtée et volumes supprimés"

# === Inspection ===
logs:
	docker compose logs -f --tail=100

ps:
	docker compose ps

status:
	@docker compose ps --format "table {{.Name}}\t{{.Status}}\t{{.Ports}}"

health:
	@echo "🔍 Test des endpoints..."
	@echo -n "  Frontend         : " && (curl -fsS -o /dev/null http://localhost && echo "OK") || echo "FAIL"
	@echo -n "  Backend API      : " && (curl -fsS -o /dev/null http://localhost/api/tasks && echo "OK") || echo "FAIL"
	@echo -n "  Dashboard API    : " && (curl -fsS -o /dev/null http://localhost/api/dashboard && echo "OK") || echo "FAIL"
	@echo -n "  Grafana          : " && (curl -fsS -o /dev/null http://localhost:3000/api/health && echo "OK") || echo "FAIL"
	@echo -n "  Prometheus       : " && (curl -fsS -o /dev/null http://localhost:9090/-/healthy && echo "OK") || echo "FAIL"
	@echo -n "  Loki             : " && (curl -fsS -o /dev/null http://localhost:3100/ready && echo "OK") || echo "FAIL"
	@echo -n "  cAdvisor         : " && (curl -fsS -o /dev/null http://localhost:8080/healthz && echo "OK") || echo "FAIL"

build:
	docker compose build

rebuild:
	@if [ -z "$(S)" ]; then echo "Usage: make rebuild S=backend"; exit 1; fi
	docker compose build $(S)
	docker compose up -d $(S)

# === DevOps demos ===
backup:
	@bash scripts/backup.sh

restore:
	@bash scripts/restore.sh

chaos:
	@bash scripts/chaos.sh

stress:
	@echo "🔥 Génération de charge CPU pendant 30s..."
	docker run --rm -d --name webmon-stress --network webmon_webmon polinux/stress stress --cpu 2 --timeout 30s
	@echo "Observez Grafana : http://$(HOST_IP):3000"
# === ELK (profil optionnel, voir docs/ELK.md) ===
ELK_SERVICES := elasticsearch logstash filebeat kibana kibana-setup

elk-start:
	docker compose --profile elk up -d --build
	@echo ""
	@echo "✅ Stack + ELK démarrées (Kibana met 1 à 2 min à être prêt)"
	@echo ""
	@echo "🔎 Kibana       : http://$(HOST_IP):5601"
	@echo "   Dashboard    : Analytics > Dashboards > WebMon - Logs (ELK)"
	@echo ""

elk-stop:
	docker compose --profile elk stop $(ELK_SERVICES)

elk-logs:
	docker compose --profile elk logs -f --tail=100 $(ELK_SERVICES)

elk-check:
	@sh scripts/elk-check.sh

elk-demo:
	@sh scripts/elk-demo.sh
