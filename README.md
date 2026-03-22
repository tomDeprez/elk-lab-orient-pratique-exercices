# Stack ELK — Elasticsearch, Logstash, Kibana

Stack ELK locale sous Docker, connectée à un VPS via tunnel SSH pour récupérer les logs Nginx en temps réel.

## Architecture

```
[VPS Nginx]
  └── Filebeat
        └── tunnel SSH (port 5044) ──→ [Machine locale]
                                            └── Logstash :5044
                                            └── Elasticsearch :9200
                                            └── Kibana :5601
```

## Prérequis

- Docker + Docker Compose
- `autossh` et `sshpass` installés localement
  ```bash
  sudo apt-get install -y autossh sshpass
  ```
- Accès SSH root au VPS
- Nginx installé sur le VPS avec logs dans `/var/log/nginx/`

## Structure du projet

```
ElasticSearch/
├── docker-compose.yml
├── tunnel-vps.sh                  ← script tunnel SSH
└── logstash/
    ├── pipeline/
    │   └── logstash.conf          ← pipeline input/filter/output
    └── config/
        └── logstash.yml
```

## Installation

### 1. Démarrer la stack ELK

```bash
docker compose up -d
```

Attendre ~2 minutes le temps qu'Elasticsearch et Kibana démarrent.

Initialiser le mot de passe du user `kibana_system` (une seule fois) :

```bash
curl -s -X POST -u elastic:changeme \
  http://localhost:9200/_security/user/kibana_system/_password \
  -H "Content-Type: application/json" \
  -d '{"password":"changeme"}'
```

### 2. Installer Filebeat sur le VPS

```bash
# Sur le VPS
curl -L -O https://artifacts.elastic.co/downloads/beats/filebeat/filebeat-8.13.0-amd64.deb
dpkg -i filebeat-8.13.0-amd64.deb
```

Configurer `/etc/filebeat/filebeat.yml` :

```yaml
filebeat.inputs:
  - type: filestream
    id: nginx-access
    paths:
      - /var/log/nginx/access.log
      - /var/log/nginx/fsociety_access.log
    tags: ["nginx", "access"]

  - type: filestream
    id: nginx-error
    paths:
      - /var/log/nginx/error.log
      - /var/log/nginx/fsociety_error.log
    tags: ["nginx", "error"]

output.logstash:
  hosts: ["localhost:5044"]   # via tunnel SSH
```

```bash
systemctl enable filebeat
systemctl start filebeat
```

### 3. Démarrer le tunnel SSH

```bash
./tunnel-vps.sh &
```

Le tunnel expose le port 5044 de ta machine sur `localhost:5044` du VPS.
Filebeat envoie vers ce port local, qui est redirigé vers Logstash.

## Accès

| Service | URL | Login |
|---|---|---|
| Kibana | http://localhost:5601 | `elastic` / `changeme` |
| Elasticsearch | http://localhost:9200 | `elastic` / `changeme` |
| Logstash API | http://localhost:9600 | — |

## Kibana — premiers pas

### Créer un Data View

1. Menu → **Management** → **Data Views**
2. Créer un Data View avec le pattern `nginx-*`
3. Champ de temps : `@timestamp`

### Recherches utiles (KQL)

```
# Par user agent
agent: *fsociety*

# Erreurs 4xx et 5xx
response >= 400

# Erreurs 5xx seulement
response >= 500

# IP spécifique
clientip: "1.2.3.4"

# URL contenant un mot
request: */admin*

# Combinaisons
agent: *fsociety* AND response >= 400
clientip: "1.2.3.4" AND request: */login*
```

### Requêtes API Elasticsearch

```bash
# Santé du cluster
curl -u elastic:changeme http://localhost:9200/_cluster/health?pretty

# Liste des index nginx
curl -u elastic:changeme http://localhost:9200/_cat/indices/nginx-*?v

# Top 10 codes HTTP
curl -u elastic:changeme http://localhost:9200/nginx-*/_search \
  -H "Content-Type: application/json" -d '{
  "size": 0,
  "aggs": { "par_code": { "terms": { "field": "response" } } }
}'

# Top 10 IPs
curl -u elastic:changew http://localhost:9200/nginx-*/_search \
  -H "Content-Type: application/json" -d '{
  "size": 0,
  "aggs": { "top_ips": { "terms": { "field": "clientip.keyword", "size": 10 } } }
}'
```

## Exercices pour progresser

### Niveau 1 — Kibana
- Créer un dashboard : top IPs, répartition codes HTTP, trafic par heure
- Créer une alerte si les 404 dépassent 50/minute
- Filtrer les 5xx et exporter en CSV

### Niveau 2 — API & pipeline
- Ajouter le plugin **GeoIP** dans Logstash pour localiser les IPs sur une carte
- Créer un **Index Template** avec un mapping personnalisé
- Tester les agrégations : `date_histogram`, `terms`, `avg`

### Niveau 3 — Administration
- Mettre en place **ILM** (Index Lifecycle Management) : garder 30 jours de logs, supprimer automatiquement les anciens
- Faire une **snapshot** (backup) vers un dossier local
- Ajouter **Metricbeat** sur le VPS pour monitorer CPU/RAM/disque

## Ajouter le plugin GeoIP (optionnel)

Dans `logstash/pipeline/logstash.conf`, dans le bloc `filter` après le grok :

```ruby
geoip {
  source => "clientip"
  target => "geoip"
}
```

Redémarrer Logstash :
```bash
docker restart logstash
```

Dans Kibana, créer une visualisation **Maps** avec le champ `geoip.location`.

## Commandes utiles

```bash
# Statut des containers
docker compose ps

# Logs d'un service
docker logs elasticsearch --tail 50
docker logs kibana --tail 50
docker logs logstash --tail 50

# Redémarrer un service
docker restart logstash

# Arrêter toute la stack
docker compose down

# Arrêter et supprimer les données
docker compose down -v
```

## Notes

- Les index sont en statut `yellow` en mode single-node — c'est normal (pas de réplicas possible sur un seul nœud).
- Le mot de passe `changeme` est pour le dev/perso uniquement.
- Le tunnel SSH doit être actif pour que Filebeat puisse envoyer les logs.
- Pour que le tunnel survive aux redémarrages, créer un service systemd (voir section avancée).
# elk-lab-orient-pratique-exercices
