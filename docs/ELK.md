# WebMon - Centralisation des logs avec ELK

Ce document décrit le profil `elk` de WebMon. Il ajoute une chaîne de logs centralisée :
Filebeat, Logstash, Elasticsearch et Kibana.

L'application surveillée est la stack WebMon elle-même. Les sources de logs sont :

- le reverse proxy Nginx ;
- le backend Node.js ;
- PostgreSQL ;
- le moteur d'auto-réparation `webmon-monitor`.

Il n'y a donc pas d'application de démonstration séparée.

---

## 1. Architecture

```mermaid
flowchart LR
    subgraph WebMon
        N[webmon-nginx<br/>logs d'accès JSON]
        B[webmon-backend<br/>logs de requêtes]
        P[webmon-postgres]
        M[webmon-monitor<br/>actions de réparation]
    end

    D[(/var/lib/docker/containers<br/>stdout / stderr)]
    F[Filebeat]
    L[Logstash<br/>pipeline webmon.conf]
    E[(Elasticsearch<br/>webmon-logs-AAAA.MM.JJ)]
    K[Kibana :5601<br/>dashboard WebMon - Logs]
    S[kibana-setup<br/>import automatique]

    N & B & P & M --> D
    D --> F -->|beats :5044| L -->|HTTP :9200| E --> K
    S -.->|saved objects| K
```

Le cheminement d'un log est le suivant :

1. Chaque conteneur écrit sur stdout/stderr, et Docker stocke ces sorties dans `/var/lib/docker/containers/*/*.log`.
2. **Filebeat** lit ces fichiers et ajoute le nom du conteneur (`add_docker_metadata`). Il ignore les conteneurs ELK pour éviter que la chaîne se journalise elle-même.
3. **Logstash** découpe chaque ligne en champs : statut HTTP, temps de réponse, IP cliente, niveau, action de réparation…
4. **Elasticsearch** indexe les documents dans un index par jour, `webmon-logs-AAAA.MM.JJ`. Le mapping est fixé par un template.
5. **Kibana** affiche le dashboard. Le conteneur `kibana-setup` l'importe automatiquement au démarrage.

---

## 2. Démarrage

### Prérequis

- Environ **3 Go de RAM libres** en plus de la stack WebMon :
  - Elasticsearch : 512 Mo de heap, environ 1 Go au total ;
  - Logstash : 256 Mo de heap ;
  - Kibana : environ 1 Go.
- Sur l'hôte Linux, Elasticsearch exige `vm.max_map_count >= 262144` :

```bash
sudo sysctl -w vm.max_map_count=262144
```

Pour rendre ce réglage permanent :

```bash
echo 'vm.max_map_count=262144' | sudo tee /etc/sysctl.d/99-elasticsearch.conf
```

### Commandes

| Commande | Effet |
|---|---|
| `make elk-start` | Démarre la stack WebMon et ELK, et reconstruit Nginx pour les logs JSON. |
| `make elk-demo` | Joue les scénarios de test (section 6). |
| `make elk-check` | Valide la chaîne de bout en bout et affiche les compteurs. |
| `make elk-logs` | Affiche les logs d'Elasticsearch, Logstash, Filebeat et Kibana. |
| `make elk-stop` | Arrête uniquement les conteneurs ELK. |
| `make clean` | Arrête tout, ELK compris, et supprime les volumes. |

Sans `make` :

```bash
docker compose --profile elk up -d --build
```

Kibana met 1 à 2 minutes à démarrer. Ouvrez ensuite :

```text
http://<IP>:5601  →  Analytics  →  Dashboards  →  WebMon - Logs (ELK)
```

Pour n'exposer Kibana que sur la machine locale :

```bash
KIBANA_BIND=127.0.0.1 make elk-start
```

---

## 3. Fichiers

| Rôle | Fichiers |
|---|---|
| Application et logs | `nginx/nginx.conf` (format `webmon_json`), `backend/src/index.js` (log de chaque requête) |
| Collecte | `elk/filebeat/filebeat.yml` |
| Traitement | `elk/logstash/pipeline/webmon.conf` |
| Stockage et intégration | `docker-compose.yml` (profil `elk`), `elk/logstash/templates/webmon-logs.json` |
| Visualisation | `elk/kibana/webmon-logs.ndjson`, `elk/kibana/setup.sh` |
| Tests et validation | `scripts/elk-demo.sh`, `scripts/elk-check.sh` |

### Correspondance avec le plan initial (application Flask)

| Plan initial | Dans WebMon |
|---|---|
| Application Flask qui écrit des logs JSON | Nginx écrit ses logs d'accès en JSON ; le backend Node.js journalise chaque requête. |
| Routes `/error`, `/notfound`, `/slow` | Les vraies erreurs de la stack : 404 sur des routes inconnues, 500 quand PostgreSQL tombe, temps de réponse mesurés par Nginx. |
| Niveaux INFO / WARNING / ERROR | Champ `level` calculé par Logstash (section 4). |
| Détection d'erreurs critiques | Événements `recovery` émis par le moteur d'auto-réparation de WebMon. |

---

## 4. Champs indexés

| Champ | Type | Origine |
|---|---|---|
| `@timestamp` | date | Heure de la requête Nginx, sinon heure de lecture par Docker. |
| `service_name` | keyword | Nom du conteneur, par exemple `webmon-nginx`. |
| `event_type` | keyword | `http` (Nginx), `backend_request`, `recovery` ou `application`. |
| `level` | keyword | `INFO`, `WARNING` ou `ERROR`. |
| `message` | text | Ligne brute. |
| `client_ip` | ip | Nginx. |
| `method`, `path` | keyword | Nginx et backend. |
| `status` | integer | Nginx et backend. |
| `response_time` | float | Nginx (`$request_time`, en secondes). |
| `bytes` | long | Nginx. |
| `http_user_agent` | keyword | Nginx. |
| `recovery_action` | keyword | Monitor : `restart`, `reconstruct`, `recovered`… |
| `recovery_target` | keyword | Monitor : conteneur réparé. |
| `recovery_result` | keyword | Monitor : `success` ou `failed`. |

Règles de calcul du niveau (`level`) :

1. Pour une requête HTTP : `status >= 500` donne **ERROR**, `status >= 400` donne **WARNING**, sinon **INFO**.
2. Pour les autres lignes, le niveau dépend des mots-clés :
   - **ERROR** : `error`, `fatal`, `panic`, `failed`, `failure`, `exception` ou `ECHEC` ;
   - **WARNING** : `warn`, `warning`, `unavailable` ou `timeout` ;
   - **INFO** dans les autres cas.

---

## 5. Dashboard Kibana

Le dashboard « WebMon - Logs (ELK) » couvre les dernières 24 heures et se rafraîchit toutes les 30 secondes.

| Panneau | Contenu | Requête |
|---|---|---|
| Requêtes HTTP | Nombre total de requêtes | `event_type:http` |
| Erreurs serveur (5xx) | Nombre de réponses 5xx | `event_type:http and status >= 500` |
| Pages introuvables (404) | Nombre de 404 | `event_type:http and status:404` |
| Logs de niveau ERROR | Nombre de logs ERROR | `level:ERROR` |
| Évolution des logs par niveau | Histogramme INFO / WARNING / ERROR dans le temps | |
| Répartition INFO / WARNING / ERROR | Donut | |
| Temps de réponse HTTP | Courbes du temps moyen et maximal | `event_type:http` |
| Requêtes les plus lentes | Top des chemins par temps maximal | `event_type:http` |
| Adresses IP générant le plus d'erreurs | Top des IP avec un statut >= 400 | `event_type:http and status >= 400` |
| Logs par service | Barres empilées par niveau | |
| Auto-réparation WebMon | Actions par cible et par résultat | `event_type:recovery` |
| Journal des erreurs | Recherche enregistrée des derniers logs ERROR | `level:ERROR` |

Couleurs des niveaux : ERROR en rouge, WARNING en orange, INFO en bleu.

### Modifier le dashboard

1. Modifiez le dashboard dans Kibana, puis enregistrez-le.
2. Ouvrez **Stack Management → Saved Objects** et sélectionnez le dashboard « WebMon - Logs (ELK) ».
3. Cliquez sur **Export**, en incluant les objets liés.
4. Remplacez `elk/kibana/webmon-logs.ndjson` par le fichier exporté, puis committez.

Au prochain démarrage, `kibana-setup` réimporte ce fichier en écrasant les objets existants. Pour réimporter tout de suite :

```bash
docker compose --profile elk up kibana-setup
```

### Dashboard pour l'ELK du groupe (Flask et VM)

`elk/kibana/groupe-flask-vms.ndjson` est un second dashboard, « Projet ELK - Application Flask et VMs ».
Il est fait pour l'ELK du groupe, qui reçoit les index `flask-logs-*`, `all-vms-logs-*` et `vm2-logs-*`.

Dans ces index, Logstash stocke chaque log brut dans le champ `message`. Les champs utiles sont donc
extraits au moment de la lecture, par des *runtime fields* définis dans les deux data views du fichier.
Ces champs sont `level`, `status`, `method`, `path`, `client_ip`, `response_time`, `vm`, `program` et `log_file`.

Ce fonctionnement a deux conséquences :

- il n'y a rien à modifier dans Logstash et rien à réindexer : les logs déjà stockés en profitent aussi ;
- le niveau tient compte du code HTTP : une 404 passe en WARNING, une 5xx en ERROR,
  même si l'application l'a journalisée en INFO.

Pour l'installer, ouvrez **Stack Management → Saved objects → Import**, choisissez `groupe-flask-vms.ndjson`
et cochez *Automatically overwrite conflicts*.

Le fichier est produit par `elk/kibana/generateurs/groupe_flask_vms.py`. Pour le régénérer :

```bash
python3 elk/kibana/generateurs/groupe_flask_vms.py elk/kibana/groupe-flask-vms.ndjson
```

À terme, la bonne pratique est de découper les logs dans Logstash plutôt que dans Kibana. Il faut alors :

1. ajouter un filtre `json` sur `[flask_event][message]` dans le pipeline du groupe ;
2. définir un mapping typé pour les nouveaux champs ;
3. supprimer les runtime fields devenus inutiles.

---

## 6. Scénarios de test

`make elk-demo` joue trois scénarios :

| Scénario | Action | Résultat attendu dans Kibana |
|---|---|---|
| 1. Trafic normal | 60 requêtes sur `/`, `/api/containers` et `/api/dashboard` | Le compteur de requêtes augmente, la majorité des logs est INFO, le temps de réponse est visible. |
| 2. Pages introuvables | 30 requêtes sur des routes inexistantes | Le compteur 404 augmente, des logs WARNING apparaissent, l'IP du client figure dans le top des IP. |
| 3. Panne PostgreSQL | Arrêt de `webmon-postgres` pendant 20 s, avec des appels à `/api/tasks` | Des 5xx et des logs ERROR apparaissent, le service `webmon-backend` passe en erreur. Si la politique l'autorise, des actions de réparation sont visibles. |

Variables utiles :

```bash
SKIP_OUTAGE=1 make elk-demo
```

```bash
OUTAGE_SECONDS=40 make elk-demo
```

```bash
BASE_URL=http://<IP> make elk-demo
```

Attendez environ 30 secondes, le temps que les logs traversent la chaîne. Lancez ensuite :

```bash
make elk-check
```

### Captures pour le rapport

- [ ] Dashboard complet après `make elk-demo`.
- [ ] Panneau des 5xx et histogramme des niveaux pendant la panne PostgreSQL.
- [ ] Top des IP en erreur et requêtes les plus lentes.
- [ ] **Discover** filtré sur `level:ERROR`, avec un document déplié montrant les champs extraits.
- [ ] Panneau « Auto-réparation WebMon », si une action a eu lieu.
- [ ] Sortie de `make elk-check`.

---

## 7. Dépannage

| Symptôme | Cause probable | Solution |
|---|---|---|
| `webmon-elasticsearch` redémarre en boucle | `vm.max_map_count` trop bas, ou mémoire insuffisante | Voir la section 2, puis `docker logs webmon-elasticsearch`. |
| Index vide | Filebeat ne lit pas les logs | Lancez `docker logs webmon-filebeat`. Filebeat tourne en root et a besoin de `/var/lib/docker/containers` et du socket Docker. |
| Index rempli mais `event_type:http` à 0 | Nginx n'a pas été reconstruit | `docker compose up -d --build nginx` |
| Champs `_grokparsefailure` ou `_jsonparsefailure` | Format de log modifié | Adaptez `elk/logstash/pipeline/webmon.conf`, puis `docker compose --profile elk restart logstash`. |
| Dashboard absent | Échec de l'import Kibana | `docker logs webmon-kibana-setup`, puis `docker compose --profile elk up kibana-setup`. |
| « No results » dans Kibana | Plage de temps trop courte, ou aucune requête jouée | Élargissez la plage, puis lancez `make elk-demo`. |

---

## 8. Sécurité

Ce profil sert à la démonstration et au projet :

- La sécurité d'Elasticsearch est désactivée (`xpack.security.enabled=false`). En contrepartie, Elasticsearch n'est **pas publié** sur l'hôte : seuls Logstash et Kibana l'atteignent, par le réseau Docker.
- Kibana est publié sur le port 5601 **sans authentification**. Sur une machine exposée, utilisez `KIBANA_BIND=127.0.0.1` avec un tunnel SSH, ou un pare-feu.
- Filebeat a un accès en lecture au socket Docker pour lire les métadonnées des conteneurs.

En production, il faudrait activer la sécurité X-Pack : utilisateurs, TLS entre composants, et rôles Kibana.
