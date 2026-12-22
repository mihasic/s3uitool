# S3 & SQS UI for RustFS and ElasticMQ

A single-container web application to manage S3 and SQS resources.

![Playwright S3 Screenshots](./assets/pw-bucket.gif)
![Playwright SQS Screenshots](./assets/pw-queues.gif)

## Features

- **S3**: browse buckets, view and edit files in place (syntax highlighting, images, docx), upload, copy, move, recursive delete.
- **SQS**: queues with message counts, send/receive/purge messages.
- **Profiles**: switch between several AWS accounts or emulators.
- **Single container**: frontend and backend in one image.

## Usage

Add the following service to your `docker-compose.yml`:

```yaml
services:
  rustfs:
    image: rustfs/rustfs:latest
    environment:
      - RUSTFS_ACCESS_KEY=test
      - RUSTFS_SECRET_KEY=testsecret
    ports:
      - "9000:9000"

  elasticmq:
    image: softwaremill/elasticmq-native:latest
    ports:
      - "9324:9324"

  s3uitool:
    image: ghcr.io/mihasic/s3uitool:latest
    ports:
      - "8000:8000"
    environment:
      - AWS_S3_ENDPOINT_URL=http://rustfs:9000
      - AWS_SQS_ENDPOINT_URL=http://elasticmq:9324
      - AWS_DEFAULT_REGION=us-east-1
      - AWS_ACCESS_KEY_ID=test
      - AWS_SECRET_ACCESS_KEY=testsecret
    depends_on:
      - rustfs
      - elasticmq
```

### Running with Local AWS Credentials

If you want to run the container using your local AWS CLI credentials (including SSO), copy the content of the `scripts/` directory (including `docker-compose.yml`) to your local machine and run:

**Linux / macOS:**

```bash
./start.sh
```

**Windows:**

```powershell
.\start.ps1
```

These scripts automatically export your current AWS session credentials and pass them to the container.

### Multiple AWS Profiles

The UI can switch between several AWS targets. The selected profile is part of the URL
(`/<profile>/s3/<bucket>`), so links and bookmarks stay tied to one account. Profiles are
fully isolated: separate SDK clients, separate caches, and no cross-profile copy.

Profiles come from three sources:

1. **The global `AWS_*` variables** — always present, always the default profile. Rename it
   with `DEFAULT_PROFILE_ID` / `DEFAULT_PROFILE_LABEL`.
2. **Extra bindings declared as `PROFILE_<id>_*` groups**, for example a second bucket store
   or another emulator:

   ```yaml
   environment:
     - PROFILE_staging_LABEL=Staging
     - PROFILE_staging_REGION=eu-west-1
     - PROFILE_staging_ACCESS_KEY_ID=AKIA...
     - PROFILE_staging_SECRET_ACCESS_KEY=...
     # or delegate credentials to a ~/.aws profile instead of static keys:
     - PROFILE_prod_AWS_PROFILE=prod-sso
   ```

   Supported suffixes: `LABEL`, `REGION`, `ENDPOINT_URL`, `S3_ENDPOINT_URL`,
   `SQS_ENDPOINT_URL`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `SESSION_TOKEN`,
   `AWS_PROFILE`, `ENABLE_S3`, `ENABLE_SQS`. Service-specific endpoints fall back to the
   group's `ENDPOINT_URL`, and `ENABLE_S3`/`ENABLE_SQS` inherit the global flags.

3. **Profiles found in `~/.aws/config` and `~/.aws/credentials`**, including SSO,
   `credential_process` and assume-role profiles. This needs the files to be readable by the
   server, so it does nothing in the stock container unless you mount them:

   ```yaml
   volumes:
     - ~/.aws:/root/.aws:ro
   ```

> **Security**: this app has no authentication. Anyone who can reach it can use every profile
> it lists. Do not mount `~/.aws` (or set `ENABLE_PROFILE_DISCOVERY=0`) on a host reachable
> beyond localhost, and prefer `AWS_CONFIG_PROFILES` to expose only the profiles you mean to.

Profile ids are slugified for the URL, and ids that would collide with an API route or a
static asset (`api`, `s3`, `sqs`, `assets`, …) are renamed with a warning at startup.
Pre-profile URLs such as `/s3/documents?prefix=project/` redirect to the default profile,
and the unprefixed `/api/s3/...` endpoints keep working.

### Configuration

| Environment Variable                                                | Default           | Description                                                                                           |
| ------------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------- |
| `AWS_S3_ENDPOINT_URL`                                               | AWS               | S3 endpoint (e.g. RustFS).                                                                            |
| `AWS_SQS_ENDPOINT_URL`                                              | AWS               | SQS endpoint (e.g. ElasticMQ).                                                                        |
| `AWS_ENDPOINT_URL`                                                  | AWS               | Shared fallback for whichever service-specific endpoint is unset.                                     |
| `AWS_DEFAULT_REGION`                                                | SDK default       | AWS region.                                                                                           |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` | SDK default chain | Static credentials.                                                                                   |
| `ENABLE_S3`                                                         | `true`            | Enable S3 features. Overridable per profile.                                                          |
| `ENABLE_SQS`                                                        | `true`            | Enable SQS features. Overridable per profile.                                                         |
| `DEFAULT_PROFILE_ID`                                                | `default`         | URL id of the profile built from the global `AWS_*` variables.                                        |
| `DEFAULT_PROFILE_LABEL`                                             | `Default`         | Display name of that profile in the switcher.                                                         |
| `PROFILE_<id>_*`                                                    | `None`            | Declares an extra profile. See [Multiple AWS Profiles](#multiple-aws-profiles).                       |
| `ENABLE_PROFILE_DISCOVERY`                                          | `true`            | Read `~/.aws` for additional profiles. Set to `0` to expose only the ones you configured.             |
| `AWS_CONFIG_PROFILES`                                               | `None`            | Comma-separated allowlist limiting which `~/.aws` profiles are exposed.                               |
| `MAX_UPLOAD_MB`                                                     | `512`             | Maximum multipart upload size. Bun buffers the body in memory, so this also bounds per-upload memory. |
| `PORT`                                                              | `8000`            | Port the server listens on.                                                                           |
| `STATIC_DIR`                                                        | `/app/static`     | Directory holding the built frontend.                                                                 |

## Development

Needs Docker (with Compose) and Bun. `api/` is Hono on Bun, `app/` React + Vite, `e2e/` Playwright.

`dev:api` and `seed` load a root `.env`:

```dotenv
AWS_S3_ENDPOINT_URL=http://localhost:9000
AWS_SQS_ENDPOINT_URL=http://localhost:9324
AWS_DEFAULT_REGION=us-east-1
AWS_ACCESS_KEY_ID=test
AWS_SECRET_ACCESS_KEY=testsecret
```

```bash
bun install
bun run dev                # API :8000 (hot reload) + Vite :5173 (proxies /api)
bun run dev:local          # same, pointed at the local emulators
```

### Testing

```bash
docker compose up -d rustfs elasticmq
bun run test:api:local     # API integration tests against the emulators
bun run test:app

bun run test:e2e                                   # starts `bun run dev` itself, or reuses it
docker compose up -d --build && bun run seed       # or: against the built container
APP_PORT=8000 bun run test:e2e
```

## Release

```bash
gh workflow run release.yml --ref main -f version=X.Y.Z
```

Re-runs CI, then pushes a multi-arch image to `ghcr.io/mihasic/s3uitool:X.Y.Z` and `:latest`
and creates a GitHub release.

## License

MIT
