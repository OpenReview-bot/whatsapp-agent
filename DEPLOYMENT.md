# Container deployment (WA-021)

## Build

```sh
docker build -t whatsapp-agent .
```

The image is reproducible: both stages run `bun install --frozen-lockfile`
against the committed `bun.lock` / `ui/bun.lock`. There is no unlocked
fallback; a dependency drift fails the build loudly. Base images are `oven/bun:<version>` / `oven/bun:<version>-slim`, where `<version>` is the single pinned Bun version in `.bun-version` that every CI workflow also installs.

## Run

```sh
cp .env.example .env   # then set AGENT_DASHBOARD_TOKEN and GEMINI_API_KEY
docker compose up -d
```

`AGENT_DASHBOARD_TOKEN` and `GEMINI_API_KEY` are required: `docker compose config`
fails fast with an explicit message when they are missing, so the container can
never boot without dashboard auth or a model credential.

The image sets `GEMINI_PROVIDER=api_key`, so every model call authenticates with
`GEMINI_API_KEY`; the slim image ships no `gcloud`. Check it with
`docker exec whatsapp-agent bun run cli doctor`, which reports the same credential
the server uses. Vertex AI (`GEMINI_PROVIDER=vertex`) is not supported in the
stock image, and voice notes (which use Google Cloud TTS) need Vertex credentials.

## Installing the cockpit as an app

The cockpit can be installed like an app from the browser: an install icon in the address bar on desktop Chrome or Edge, **Add to Home Screen** in Safari on iPhone and iPad, or **Install app** in Chrome on Android. The browser only offers this on HTTPS, or on `localhost` on the machine that runs the agent, so a remote cockpit needs the HTTPS reverse proxy described above.

Once installed, the cockpit opens in its own window and keeps only its app shell (the page, its scripts and styles, icons) for offline starts. API answers, the live event stream and media are never stored. When the agent cannot be reached, the cockpit says so and shows no data. Demo mode (`bun run demo`) never installs the shell.

Under **Settings → General → Notifications on this device**, each kind of alert (replies waiting for approval, missed calls, conversations that need you, WhatsApp disconnected) can be turned on for that device. All are off until you turn one on, which is when the browser asks for permission. Alerts show while the cockpit is open, in the background too, and never include customer messages or numbers.

## Runtime properties (verified on a clean Linux daemon)

- Non-root: the process runs as the `bun` user (uid 1000).
- Persistence: the named volume `whatsapp-agent-data` is mounted at `/app/data`
  with `bun:bun` ownership; SQLite state survives `docker restart` and rebuilds.
- Probes: Docker HEALTHCHECK and the compose healthcheck both hit
  `GET /health` (liveness, no auth; `/healthz` is also kept for compatibility) every 30s with a 5s timeout.
- Resources: compose caps the service at 1.5 CPU / 1024M, reserving 0.25 CPU /
  256M, matching the low-spec VPS target.

## Optional components

- `WHATSAPP_TRANSPORT=meta-cloud` uses the Meta Cloud API instead of the
  self-hosted Baileys companion; see `.env.example` section 3 and
  `docs/meta-cloud-api-adapter.md` for the required `META_CLOUD_*` values.
- The Python media worker (`workers/media-python`) is optional and not part of
  this image; media features degrade gracefully when it is absent.
- `DATABASE_URL` switches persistence from local SQLite WAL to PostgreSQL;
  see `docs/POSTGRES_MIGRATION.md`.

## Optional system dependencies

Some features shell out to system binaries. The stock image installs the ones
that work without extra credentials; the rest are listed so a self-hosted build
can add them deliberately.

| Binary | Feature | In the stock image | Without it |
| --- | --- | --- | --- |
| `cwebp` (Debian `webp`) | Sticker Studio (`POST /api/media/sticker`, `POST /api/chats/:chatId/stickers`) | Yes | Sticker endpoints answer `503 cwebp utility is not installed on this server` |
| `ffmpeg` | Voice-note replies (WAV to OGG Opus) | No | Voice synthesis fails; it also needs Google Cloud credentials from `gcloud`, which the stock image does not include |
| `gcloud` | `GEMINI_PROVIDER=vertex` or `auto` credential lookup | No | Use `GEMINI_PROVIDER=api_key` with `GEMINI_API_KEY` (the image default) |

To add a missing tool, extend the runner stage with
`apt-get install -y --no-install-recommends <package>` before `USER bun`.

## RepoCloud / One-Click Docker Deployment

Deploy directly from the prebuilt GHCR image (`ghcr.io/immamdouhaboammar/whatsapp-agent:latest`) or via `docker-compose.yml`:

1. **Image & Port**: `ghcr.io/immamdouhaboammar/whatsapp-agent:latest`, container port `3000`, healthcheck path `GET /health`.
2. **Persistent Volume**: Mount a persistent volume to `/app/data` (`DATA_DIR=/app/data`) so SQLite databases and `./data/session` Baileys credentials survive restarts and redeploys.
   If you set `WA_UPGRADE_SNAPSHOT=1`, also mount a persistent volume at `/app/upgrade-snapshots`. Pre-upgrade snapshots are written there, beside the data directory, and the image's `VOLUME` line alone gives each new container a fresh anonymous volume, so without your own mount the snapshot is gone after the redeploy that migrated the data.
3. **Required Environment Variables**:
   - `GEMINI_API_KEY`: Your Google Gemini API key (the image defaults to `GEMINI_PROVIDER=api_key`).
   - `AGENT_DASHBOARD_TOKEN`: Random secret (`>= 24` chars, e.g. `openssl rand -hex 32`) required because `HOST=0.0.0.0`.
   - `HOST=0.0.0.0`, `PORT=3000`, `DATA_DIR=/app/data`.
4. **Reverse Proxy**: RepoCloud's HTTPS proxy forwards `X-Forwarded-Proto` and `X-Forwarded-Host`. Set `AGENT_TRUSTED_PROXY=true` so the server honors them for `Secure` `HttpOnly` `SameSite=Strict` session cookies and same-origin requests; forwarded headers are ignored without it. The API pins the `Host` header to loopback and configured hosts — add the public domain to `AGENT_ALLOWED_ORIGINS` (or `AGENT_ALLOWED_HOSTS`) or requests under that hostname are rejected with 403.

## One-Click Render Deployment (`render.yaml`)

`render.yaml` defines a single Docker `web` service (`fable-whatsapp-agent`) built from the root `Dockerfile`, with `healthCheckPath: /health` and a persistent disk mounted at `/app/data` (`DATA_DIR=/app/data`).

- **Persistent disk caveat**: Baileys maintains a stateful WebSocket session and SQLite WAL files under `DATA_DIR`. Keep the persistent disk attached (paid Render plan required for disks) so credentials and local database state survive restarts and redeploys; ephemeral filesystems lose paired WhatsApp sessions on restart.
- **Upgrade snapshots**: Render attaches one disk per service, and `render.yaml` mounts it at `/app/data`. Pre-upgrade snapshots (`WA_UPGRADE_SNAPSHOT=1`) go to `/app/upgrade-snapshots`, which is not on that disk, so they do not survive a redeploy. For a new service that wants them, mount the disk one level up (for example at `/app/disk`) and set `DATA_DIR=/app/disk/data`, so snapshots land in `/app/disk/upgrade-snapshots` on the same disk. Do not change the mount path of a service that already has data on its disk, because the data stays at the old path.
- **Deploy-time prompts**: Provide `GEMINI_API_KEY` and set `AGENT_ALLOWED_ORIGINS` to your deployed `https://<service>.onrender.com` origin (so Host pinning accepts requests behind Render's proxy). `AGENT_DASHBOARD_TOKEN` is auto-generated via `generateValue: true`.

## GitHub Codespaces (`.devcontainer/devcontainer.json`)

Opening the repository in GitHub Codespaces installs Bun `1.4.4` (matching `.bun-version`) and Node.js 22, runs frozen installs for root and `ui/` with `CI=1` (so no git hooks are installed), and forwards port `3000` labeled `Fable Cockpit`. Creating the Codespace builds nothing and writes no `.env`; both are your call.

Once attached, copy `.env.example` to `.env`, set `HOST=0.0.0.0`, `PORT=3000` and `GEMINI_API_KEY` (or another `LLM_PROVIDER`), then test with `bun run cli simulate "السلام عليكم، المنتج متوفر وبكام؟"` or build and launch the cockpit with `bun run build && bun run start`. A repository admin can turn on Codespaces prebuilds (Settings, Codespaces, Set up prebuild) so new Codespaces start with the dependencies already installed.

## Additional Docker & Volumes Hosting Options

| Platform | One-click README button | Persistent storage | Notes |
| --- | --- | --- | --- |
| [Koyeb](https://www.koyeb.com/docs/build-and-deploy/deploy-to-koyeb-button) | Yes (URL button in `README.md`) | Koyeb Volumes | No repo config file required. On deploy, set `GEMINI_API_KEY`, a random `AGENT_DASHBOARD_TOKEN` (`>= 24` chars), `AGENT_ALLOWED_ORIGINS` (your `https://...koyeb.app` URL), and mount a volume at `/app/data`. |
| [Zeabur](https://zeabur.com/docs/en-US/get-started/migration/fly-io) | Via template | Zeabur Volumes | Auto-detects `Dockerfile`; supports attaching Volumes and Redis with HTTPS. Requires creating a template in Zeabur before adding a README deploy button. |
| [Fly.io](https://docs.fly.io/blueprints/working-with-docker) | CLI (`fly.toml`) | Fly Volumes | Runs the Docker image as a micro-VM; mount a Fly Volume at `/app/data` and configure `GET /health` in `fly.toml`. |
| [Sealos](https://github.com/labring/sealos) | Via app template | Persistent volumes | Kubernetes-based UI with templates for Redis, PostgreSQL, and S3 in the same workspace. |
| [Easypanel](https://easypanel.io/) / CapRover | VPS dashboard | Host volumes | Lightweight GUI alternatives to Coolify/Dokploy for running `docker-compose.yml` on your own VPS. |

## Deploy on Coolify

Use [`deploy/coolify/docker-compose.yml`](deploy/coolify/docker-compose.yml) with Coolify v4 Compose Magic Variables:

1. In Coolify, select **+ New** → **Docker Compose Empty**.
2. Paste the contents of [`deploy/coolify/docker-compose.yml`](deploy/coolify/docker-compose.yml).
3. Coolify automatically generates the HTTPS URL (`SERVICE_URL_FABLE_3000`), a 64-char `AGENT_DASHBOARD_TOKEN` (`SERVICE_PASSWORD_64_TOKEN`), and Host pinning values (`AGENT_ALLOWED_ORIGINS`, `AGENT_ALLOWED_HOSTS`).
4. Set `GEMINI_API_KEY` (or switch `LLM_PROVIDER`) in the service environment variables and click **Deploy**.
5. Persistent data (SQLite WAL and Baileys session files) is stored in the `fable-data` volume mounted at `/app/data`.

## Deploy on Dokploy

The blueprint in [`deploy/dokploy/fable-whatsapp-agent/`](deploy/dokploy/fable-whatsapp-agent/) matches the `Dokploy/templates` structure (`docker-compose.yml`, `template.toml`, `meta.json`, and SVG logo):

1. In Dokploy, create a **Compose** service connected to this GitHub repository and set the Compose path to `deploy/dokploy/fable-whatsapp-agent/docker-compose.yml` (or import the blueprint folder).
2. Configure the domain pointing to service `fable` on port `3000` (exposed internally without host port bindings).
3. Set `GEMINI_API_KEY`, a random `AGENT_DASHBOARD_TOKEN` (`>= 24` chars), `AGENT_ALLOWED_ORIGINS=https://<your-domain>`, `AGENT_ALLOWED_HOSTS=<your-domain>`, and `AGENT_TRUSTED_PROXY=true`.
4. Click **Deploy**; persistent state lives in the `fable-data` (`/app/data`) and `redis-data` (`/data`) volumes.
