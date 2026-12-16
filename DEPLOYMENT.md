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
3. **Required Environment Variables**:
   - `GEMINI_API_KEY`: Your Google Gemini API key (the image defaults to `GEMINI_PROVIDER=api_key`).
   - `AGENT_DASHBOARD_TOKEN`: Random secret (`>= 24` chars, e.g. `openssl rand -hex 32`) required because `HOST=0.0.0.0`.
   - `HOST=0.0.0.0`, `PORT=3000`, `DATA_DIR=/app/data`.
4. **Reverse Proxy**: RepoCloud's HTTPS proxy forwards `X-Forwarded-Proto` and `X-Forwarded-Host`. Set `AGENT_TRUSTED_PROXY=true` so the server honors them for `Secure` `HttpOnly` `SameSite=Strict` session cookies and same-origin requests; forwarded headers are ignored without it. The API pins the `Host` header to loopback and configured hosts — add the public domain to `AGENT_ALLOWED_ORIGINS` (or `AGENT_ALLOWED_HOSTS`) or requests under that hostname are rejected with 403.
