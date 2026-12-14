# Docker and deployment

Riwaq's API needs three services in production, plus the optional web console:

- the Riwaq API;
- PostgreSQL 16 with pgvector;
- Redis or DragonflyDB for durable jobs, shared limits, and caching.
- the Next.js management console.

The repository provides two Compose files:

| File | Purpose | Application source |
| --- | --- | --- |
| `docker-compose.yml` | local development with source live reload | builds this checkout |
| `docker-compose.prod.yml` | production-style deployment | pulls the API and web images from GHCR |

## Requirements

- a current Docker Engine or Docker Desktop release
- Docker Compose v2 (`docker compose`, not the old `docker-compose` command)
- an Anthropic or OpenAI-compatible key, either as a deployment default or configured
  later for each organization

## Run locally with Docker Compose

```bash
cp .env.example .env
```

Set `ANTHROPIC_API_KEY`, or set `OPENAI_API_KEY` and `OPENAI_BASE_URL`. Then start the
stack:

```bash
docker compose up --build
```

The services are available at:

- API: `http://localhost:3000`
- dashboard: `http://localhost:3001`
- PostgreSQL from the host: `localhost:5433`
- DragonflyDB from the host: `localhost:6379`

Migrations run automatically when the API starts. Check it with:

```bash
curl http://localhost:3000/health
curl http://localhost:3000/ready
```

For the host dashboard, set `ADMIN_TOKEN` and a separate
`RIWAQ_DASHBOARD_TOKEN` in `.env` before starting the stack. Compose forwards
the admin credential by default. Open `http://localhost:3001` to create or
switch organizations. When changing only dashboard settings, recreate the web service.

```bash
docker compose up -d --force-recreate web
```

Stop the stack without deleting data:

```bash
docker compose down
```

To also delete the local database and Dragonfly volumes:

```bash
docker compose down --volumes
```

## Run the published production image with Compose

In the deployment directory, create `.env` beside `docker-compose.prod.yml`. If you already have a production environment file, use it as `.env` and keep your existing credentials.

```bash
cp -n .env.production.example .env
openssl rand -base64 32  # use for SECRET_ENCRYPTION_KEY
openssl rand -base64 32  # use a different value for END_USER_SIGNING_SECRET
openssl rand -hex 32     # use for POSTGRES_PASSWORD
openssl rand -hex 32     # use for ADMIN_TOKEN
openssl rand -hex 32     # use a different value for RIWAQ_DASHBOARD_TOKEN
```

Replace every `change-me` value in `.env`. Keep this Git-ignored file private.
Compose loads it directly into the API. The database and dashboard receive only their own settings.
Compose sets the internal database and cache URLs and keeps the API on container port 3000.
The five required secrets are enough to start a fresh Compose deployment. After signing in,
open **System settings → AI connections**. Select **Configure chat**, enter the provider
URL and key, then select **Next** to search the provider’s models. Save and test the connection.
Use **Configure embeddings** before indexing data to choose a different embedding service.
Compose permits `api.openai.com,api.anthropic.com,api.groq.com,openrouter.ai` by default.
For other providers, set `LLM_ALLOWED_HOSTS` to the full list of approved hostnames.

### Domains and ports

Route the dashboard domain to `web` on container port `3001`. No dashboard URL variable
is needed. Use HTTPS for the production session cookie and preserve the original host
through your proxy. The dashboard reaches the API internally at `http://api:3000`.
If you publish the API, route its domain to `api` on container port `3000` and set
`RIWAQ_PUBLIC_API_URL` to that external API origin for display in the dashboard.
The display defaults to `http://localhost:3000`. Set `API_PORT` and `WEB_PORT` only
to override Compose's published host ports.

Pull and start the stack:

```bash
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml ps
curl http://localhost:3000/ready
```

The API and dashboard ports are published. PostgreSQL and DragonflyDB remain on the
private Compose network. Their data is stored in named volumes, and `modelcache`
keeps the local embedding model after its first download. The dashboard keeps
`RIWAQ_API_KEY` on its server and protects the UI with `RIWAQ_DASHBOARD_TOKEN`.

The default dashboard is for **host administrators**. Set a unique strong
`RIWAQ_DASHBOARD_TOKEN` and open **Organizations** to create the first business.
Save its one-time key. Anyone with the host console login has access to every business.

For a dashboard restricted to one business, set `RIWAQ_ADMIN_TOKEN=` explicitly
empty in the Compose environment and set `RIWAQ_API_KEY` to that business's key.
Keep the API's `ADMIN_TOKEN` configured. To offer multiple independent dashboards,
run separate web services with distinct hostnames and login tokens against one API.
See [organization setup](docs/organization-customers.md). Recreate a web service after
changing its configuration.

```bash
docker compose -f docker-compose.prod.yml up -d --force-recreate web
```

View logs:

```bash
docker compose -f docker-compose.prod.yml logs -f api web
```

Upgrade to the newest release image:

```bash
docker compose -f docker-compose.prod.yml pull api web
docker compose -f docker-compose.prod.yml up -d
```

For a repeatable deployment, set both `RIWAQ_IMAGE` and `RIWAQ_WEB_IMAGE` in
`.env` to matching immutable `release-<sha>` tags instead of `latest`.

## Run only the API image with Docker

Use this when PostgreSQL/pgvector and Redis/DragonflyDB are already managed elsewhere.
Create an environment file whose `DATABASE_URL` and `REDIS_URL` point to services that
are reachable from the container, then run:

```bash
docker pull ghcr.io/fathah/riwaq:latest
docker run -d \
  --name riwaq \
  --restart unless-stopped \
  --env-file .env \
  -p 3000:3000 \
  ghcr.io/fathah/riwaq:latest
```

Do not use `localhost` in `DATABASE_URL` or `REDIS_URL` unless those services run inside
the same container. Use the managed service hostname or a Docker network service name.

## Build the image locally

```bash
docker build -t riwaq:local .
docker build -t riwaq-web:local ./web
```

Both images run as non-root users. The API listens on port 3000 and runs database
migrations before accepting traffic; the dashboard listens on port 3001.

## GitHub Container Registry publishing

`.github/workflows/docker-publish.yml` runs on every push to the `release` branch. It
builds Linux AMD64 and ARM64 API and dashboard images. Each image receives `latest`,
`release`, and `release-<short-commit-sha>` tags:

- `ghcr.io/fathah/riwaq:latest`
- `ghcr.io/fathah/riwaq:release`
- `ghcr.io/fathah/riwaq:release-<short-commit-sha>`
- `ghcr.io/fathah/riwaq-web:latest`
- `ghcr.io/fathah/riwaq-web:release`
- `ghcr.io/fathah/riwaq-web:release-<short-commit-sha>`

The workflow authenticates with GitHub's built-in `GITHUB_TOKEN`; no registry password
secret is required. The workflow grants only `contents: read` and `packages: write`.

After the first publish, open both package settings on GitHub and set their visibility
to **Public** if anonymous `docker pull` access is required. For private packages,
authenticate first with a classic personal access token that has `read:packages`:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u fathah --password-stdin
docker pull ghcr.io/fathah/riwaq:latest
docker pull ghcr.io/fathah/riwaq-web:latest
```

To publish a release, merge or push the desired commit to `release`, then verify the
`Publish Docker images` workflow in the repository's Actions page.

## Useful checks

```bash
# Validate the production Compose file without starting containers.
docker compose -f docker-compose.prod.yml config --quiet

# Show running service health.
docker compose -f docker-compose.prod.yml ps

# Inspect application logs.
docker compose -f docker-compose.prod.yml logs --tail=100 api web
```
