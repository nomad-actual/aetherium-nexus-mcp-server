# Aetherium Nexus MCP Server

## What is this repo?

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server built on Node.js that exposes a set of tools to AI clients via Streamable HTTP transport.

## Architecture

```
src/
├── app.ts                # Express entry point, mounts MCP transport on POST /mcp
├── types.ts              # Shared TypeScript types (config, weather, scraper, tools)
├── server/
│   ├── guards.ts         # Host-header / auth guards for /mcp
│   └── mcp.server.ts     # Builds the MCP server instance and registers all tools
├── tools/                # MCP tool implementations (one file per tool)
│   ├── weather.ts        # fetch-current-weather, fetch-weather-forecast
│   ├── time.ts           # fetch-current-time
│   ├── websearch.ts      # web-search (via SearXNG)
│   ├── trackpackage.ts   # track-package
│   └── website-scraper.ts# scrape-website (CRW primary, basic HTML fallback)
└── utils/
    ├── config.ts         # Environment variable parsing → AetheriumConfig singleton
    ├── logger.ts         # Pino-based logging
    ├── formatter.ts      # Locale-aware date/number formatting
    ├── location.ts       # City lookup helpers
    ├── location-db/      # Bundled world-cities JSON database
    ├── ntp.ts            # Minimal NTP client (one dgram socket per request)
    ├── promises.ts       # Promise utility helpers
    └── webscraper/
        ├── webscraper.ts # Orchestrator (routes to the right scraper, SSRF pre-check + concurrency cap)
        ├── ssrf.ts       # SSRF guard: URL validation + the SSRF-safe connect function
        ├── dispatcher.ts # Shared undici dispatchers (socket timeouts; SSRF-safe connect for scraping)
        ├── scrapeSlots.ts# FIFO scrape concurrency cap
        ├── BasicHtmlScraper.ts
        ├── CrwScraper.ts # Firecrawl-compatible CRW API client (primary web scraper)
        ├── IScraper.ts   # Scraper interface
        ├── normalizeWhitespace.ts # Whitespace normalization for scraped markdown
        └── test/         # Unit tests — see "Testing" for the test-location convention
```

Repo root also contains `openapi.json` + `docs/api.md` (generated API docs).

### Key design decisions

- **Native TypeScript execution**: The project uses `node --experimental-strip-types` to run `.ts` files directly — no build/compile step.
- **Stateless MCP server**: A fresh `McpServer` + `StreamableHTTPServerTransport` is created per POST `/mcp` request. GET and DELETE on `/mcp` return 405.
- **Tool timeout**: Each tool call gets an `AbortSignal` via `AbortSignal.timeout(config.mcpServer.toolCallRequestTimeout)` (`src/server/mcp.server.ts:40`), configurable through `TOOL_CALL_TIMEOUT` (default 30,000 ms).
- **Config singleton**: `getConfig()` in `src/utils/config.ts` parses all env vars once and caches the result. All code imports from there.
- **SSRF guard**: All outbound scrapes go through `doWebScrape`, which pre-checks the URL (`assertFetchableUrl` in `src/utils/webscraper/ssrf.ts`). The real enforcement happens at connect time: the jsdom dispatcher's custom connector (`createSsrfSafeConnect`) re-resolves DNS, refuses private/reserved addresses, and pins the first valid IP — so redirects, subresources, and DNS rebinding cannot reach internal addresses. The CRW client uses the plain `getApiDispatcher()` instead: its endpoint is operator config and may be localhost.

## Available MCP Tools

Registered in `src/server/mcp.server.ts`:

| Tool | File | Description |
|------|------|-------------|
| `fetch-current-weather` | `src/tools/weather.ts` | Current conditions at a given location |
| `fetch-weather-forecast` | `src/tools/weather.ts` | Multi-day weather forecast |
| `fetch-current-time` | `src/tools/time.ts` | NTP-synced time query |
| `web-search` | `src/tools/websearch.ts` | Web search via SearXNG |
| `track-package` | `src/tools/trackpackage.ts` | Package delivery tracking |
| `scrape-website` | `src/tools/website-scraper.ts` | Scrape web pages (primary CRW/Firecrawl-compatible scraper, basic HTML fallback) |

## How to run

### Prerequisites

- **Node.js 26** (required; `engines` in `package.json` requires `>=26`)
- **Yarn 4.19.0** via Corepack (pinned in `packageManager` in `package.json`)
- **.env file** (copy from `.env.example` and fill in values)
- **SearXNG instance** (for the `web-search` tool, set `SEARCH_HOST`)

### Development

```bash
corepack enable
yarn install
cp .env.example .env
yarn start:dev
```

- `start:dev` loads `.env` via `node --env-file=.env`; `yarn start` does not (for containers where env comes from the runtime).
- The server listens on the port/host from `.env` (defaults: `localhost:3000`).

### Production / Docker

```bash
docker compose up --build
```

The Dockerfile uses `node:26-alpine3.25` and installs production deps only (`yarn workspaces focus --production`), then runs `node --experimental-strip-types src/app.ts` directly. Node 26 Alpine ships npm but no Corepack, so the build installs `corepack@0.37.0` first to get the pinned Yarn 4. `docker-compose.yml` mounts `.env` and maps port 3030 → 3000. The release version is baked in via the `VERSION` build arg (`MCP_SERVER_VERSION`).

### Package manager

- **Yarn 4.19.0 only** — pinned via `packageManager` in `package.json`. Do not use npm or `package-lock.json`; the lockfile is `yarn.lock`.
- Run `corepack enable` once, then use `yarn install --immutable` in CI and `yarn install` locally.
- `.yarnrc.yml` sets `nodeLinker: node-modules`, `enableScripts: false`, and `npmMinimalAgeGate: 1`.
- Dependency overrides live in `resolutions` (Yarn), not `overrides` (npm).

## Configuration

**`src/utils/config.ts` is the source of truth** — it parses env vars with hardcoded defaults. `.env.example` mirrors it; if you add a new env var, update both.

| Group | env vars | Controls |
|-------|----------|----------|
| MCP Server | `MCP_SERVER_PORT`, `MCP_SERVER_HOST`, `MCP_SERVER_CORS_ALLOWED_HOSTS`, `MCP_SERVER_CORS_ALLOWED_ORIGINS`, `MCP_SERVER_AUTH_TOKEN`, `MCP_SERVER_TITLE`, `MCP_SERVER_VERSION`, `TOOL_CALL_TIMEOUT` | Port (3000), host (localhost), DNS-rebinding Host allow-list (`\|`-separated hostnames, no ports; defaults to `localhost\|127.0.0.1\|[::1]` on localhost binds, see `src/server/guards.ts`), optional exact browser origins (enforced only when set), optional bearer token for `/mcp` (unauthenticated + startup warning when empty), title, reported version (dev), tool timeout ms (30000) |
| Location | `DEFAULT_LOCATION_LAT`, `DEFAULT_LOCATION_LON` | Default lat/lon (Los Angeles); timezone derived via `geo-tz` |
| NTP | `TIMESERVER_HOST`, `TIMESERVER_PORT`, `TIMESERVER_TIMEOUT` | Time server (time.nist.gov:123, 200 ms) |
| Locale | `LOCALE_REGION`, `LOCALE_UNITS`, `LOCALE_MONTH`, `LOCALE_SHOWWEEKDAY`, `IS_24_HOUR_TIME` | Region (en-US), units, month style, weekday, 24h time |
| Search | `SEARCH_HOST`, `SEARCH_TIMEOUT`, `SEARCH_MAX_RESULTS` | SearXNG host, timeout ms, max results |
| Tracking | `TRACK_MAX_PACKAGES` | Max tracking numbers per `track-package` call (20) |
| Weather | `WEATHER_FORECAST_DAYS` | Number of days in the weather forecast (7) |
| Scraper | `SCRAPER_CONTENT_LIMIT`, `SCRAPER_REQUEST_TIMEOUT`, `SCRAPER_CONNECT_TIMEOUT`, `SCRAPER_MAX_CONCURRENT`, `SCRAPER_CRW_HOST`, `SCRAPER_CRW_API_KEY`, `SCRAPER_CRW_RENDER_JS`, `SCRAPER_CRW_ONLY_MAIN_CONTENT`, `SCRAPER_BASIC_MIN_LENGTH` | Content limits, request timeout, connect timeout ms (2000), max in-flight scrapes (10), CRW (Firecrawl-compatible) host/key/render options, min readable content length |

## Testing

Unit tests use [AVA](https://github.com/avajs/ava) (`yarn test`), configured in the `ava` key of `package.json` (`extensions: ["ts"]`, `files: ["**/*.test.ts"]`). Tests run natively via Node 26 type stripping — no loader or build step.

**Convention: unit tests live in a `test/` subfolder inside the directory they test.** E.g. tests for `src/utils/webscraper/normalizeWhitespace.ts` go in `src/utils/webscraper/test/normalizeWhitespace.test.ts`. Test files are named `*.test.ts` and import the code under test with an explicit `.ts` extension.

## Verifying your work

Verify changes like this:

```bash
# 1. Typecheck (the project's "build" step)
yarn typecheck

# 2. Run unit tests
yarn test

# 3. Start the server
yarn start:dev

# 4. Smoke-test the MCP endpoint (new terminal)
curl -s -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke-test","version":"0.0.0"}}}'
```

A healthy server responds with an SSE `message` event containing `serverInfo: { name, version, title }` — `name` and `title` are `MCP_SERVER_TITLE` and `version` is `MCP_SERVER_VERSION` (with `.env.example` values: `Simply Lovely MCP Server` / `dev`).

## Adding a new tool

1. Create a new file in `src/tools/` (e.g., `src/tools/mytool.ts`)
2. Export a `buildMyTool()` function that returns a `ToolsDef` object:
    ```ts
    import type { CallToolResult } from '@modelcontextprotocol/sdk/types.d.ts'
    import type { AetheriumConfig, ToolsDef } from '../types.ts'
    import { getConfig } from '../utils/config.ts'

    export function buildMyTool(): ToolsDef {
        return {
            name: 'mytool',
            config: {
                description: 'My tool description',
                inputSchema: {
                    // use Zod schemas here
                },
                annotations: {
                    title: 'My Tool',
                    readOnlyHint: true,
                    openWorldHint: false,
                },
            },
            handler: async (args: any, signal: AbortSignal) => {
                const config = getConfig()
                signal.throwIfAborted()
                // tool logic
                return { content: [{ type: 'text', text: 'result' }] };
            },
        };
    }
    ```
3. Register it in `src/server/mcp.server.ts` by adding `buildMyTool()` to the `toolsDef` array
4. If the tool needs config, add env var parsing to `src/utils/config.ts` and extend `AetheriumConfig` in `src/types.ts`
5. Regenerate API docs (`openapi.json`, `docs/api.md`) with the `api-docs` opencode skill

### Common pitfalls

- **`CallToolResult` is NOT exported from `src/types.ts`** — it's only imported locally there for the `ToolsDef` type. Always import `CallToolResult` directly from `@modelcontextprotocol/sdk/types.d.ts`. This is a recurring gotcha that causes `TS2459` errors.
- **`getConfig()` returns a cached singleton** — the config object is memoized on first call (`src/utils/config.ts:27`). Never mutate the returned object. If you need a modified copy (e.g., overriding `limitResults`), spread it into a new object first.
- **Always check `signal.throwIfAborted()`** early in your handler. The MCP server wraps each tool call with `AbortSignal.timeout(config.mcpServer.toolCallRequestTimeout)` (default 30s). Long-running work should also pass the signal along to downstream calls when possible.
- **No build step** — the project runs `.ts` files natively via `node --experimental-strip-types`. TypeScript is checked with `yarn typecheck`, not compiled.
- **jsdom ignores a custom `fetch` in `resources`** — `createResourceSettings` only reads `userAgent`, `dispatcher`, and `interceptors`. A timeout wired to a custom fetch silently does nothing; timeouts belong on the shared undici dispatcher (`src/utils/webscraper/dispatcher.ts`). Passing a `resources` object also turns on subresource (CSS/image) loading through that dispatcher.

## Code Style

Applies to all code, comments, commit messages, and replies.

### Communication

- Human-facing text (comment, commit message, reply): as few words as possible. Pick every word meticulously. Be down to the point. Less is more.
- No superlatives, no praise. Give the cold hard truth.
- Replies to the user follow **ASD-STE100 Simplified Technical English**: short sentences, one idea per sentence, simple words, active voice.

### Code

- No magic numbers or strings. Extract recurring or meaningful values into descriptive `const` at the top of the file, or a string literal union type. Self-explanatory one-offs stay inline. Spec values (e.g. HTTP 200 OK) get a constant regardless.
  - This codebase uses **string literal union types, not TS enums** — `node --experimental-strip-types` rejects `enum` (strip-only mode). Idiom: `LocaleUnit = 'metric' | 'imperial'` (`src/types.ts:3`).
- Reduce indentation. Avoid the arrow anti-pattern (deeply nested blocks). Use early `return` and `continue`.
- Function names under 30 characters.
- No boolean function parameters. Use an enum-like string literal union for multi-state parameters. Booleans appear only as options-object fields (existing idiom).
- Blank lines between logical blocks. Let the reader breathe.
- Comments: small `//` line comments (codebase idiom, not JSDoc) explaining *what* a block does and *why*. Use examples when possible. ASCII drawings for complete systems. JSDoc only for public contracts (see `src/utils/promises.ts`).
- Visibility: fields and functions are private by default (module scope or `private`). Widening `private` to public is a breaking design shift — ask for explicit approval first.
- Program to levels of abstraction. Low-level mechanics (raw HTTP, HTML walking) live in dedicated driver layers behind interfaces (`IScraper`). Upper layers work with domain concepts, never raw details.
- Strict layering: `app.ts` → `server/` → `tools/` → `utils/`. Each layer talks only to its immediate neighbor below. Never punch through (a tool must not call the scraper drivers directly — route via `utils/webscraper/webscraper.ts`).
  - Known violation — do not add more, do not refactor without approval: `tools/time.ts` exports a utility (`getTime`) imported by other tools.
- Always use `{}`, even on a one-line `if`. (Existing braceless guards: fix incrementally, only when touching the file.)
- Don't touch unrelated blocks. Don't add comments to code you did not create or modify. Minimize changed lines.

### Commit messages

1. Separate the subject line from the body with a single blank line.
2. Limit the subject line to 50 characters (72 is the absolute hard limit).
3. Capitalize the first letter of the subject line.
4. Do not end the subject line with a period.
5. Use the imperative mood ("Fix bug", not "Fixed" or "Adds"). Test: it must complete "If applied, this commit will [subject]".
6. Wrap the body text manually at 72 characters.
7. The body explains what and why, not how. The code explains the how.

### Bug fixes

Before writing a fix, write the failing reproduction first — a failing unit test where practical (see "Testing"), or a small script or `curl` against a running server (see "Verifying your work"). Observe it failing. Write the fix. Observe it passing.

## Documentation

- **`openapi.json`** (root) and **`docs/api.md`** are generated from the tool definitions by the `api-docs` opencode skill (`.opencode/skills/api-docs/`). Regenerate them after adding/changing tools.
- This file (`docs/AGENTS.md`) is the primary source for the `readme-gen` opencode skill, which generates `README.md`.

## CI/CD

Two workflows: `.github/workflows/ci.yml` runs `corepack enable`, `yarn install --immutable`, `yarn typecheck`, and `yarn test` on PRs and pushes to `main`. It deliberately omits `setup-node`'s `cache: yarn` — that needs a `yarn` binary, and Node 26 ships no Corepack. Dependabot still uses the `npm` ecosystem, which handles `yarn.lock`. `.github/workflows/release.yml` creates the semantic release and publishes the Docker image in one run:

- **trigger**: PR merged into `main` only (the push event is intentionally not used — a push-based guard cannot reliably dedupe squash/rebase merges)
- **version source**: git tags (`vX.Y.Z`) — do not edit `package.json`'s `version` for releases; it is not kept in sync
- **bump detection**: branch prefix — `major/` → major, `fix/`/`hotfix/` → patch, anything else (`feat/`, `chore/`, `docs/`, `test/`, no prefix) → minor

  | Example branch | Bump |
  |----------------|------|
  | `major/drop-node-24` | major |
  | `fix/scraper-timeout` | patch |
  | `feat/weather-alerts` / `chore: deps` / no prefix | minor |

- Creates a `vX.Y.Z` tag + GitHub release (notes auto-generated via `gh release create --generate-notes`), then builds the image and pushes it to GHCR as `vX.Y.Z` and `latest`. If the tag already exists the release is skipped but the image is still rebuilt.
- The release version is baked into the image via the `VERSION` build arg (exposed as `MCP_SERVER_VERSION`) and reported by the server in `initialize`.
- Runs are serialized via a `release` concurrency group.

### Branch / PR naming convention

- **Colons are INVALID in git branch names** — use slashes for branches (`fix/scraper-timeout`, `feat/weather-alerts`).
- Prefix the **branch** with `major/`, `fix/`, or `hotfix/` to control the version bump; everything else bumps minor.
- A new branch must be based on `main` after pulling it, unless otherwise specified: run `git pull origin main` first, then `git checkout -b <branch>` from the updated `main`. Never branch off an old local `main` — stale baselines cause merge conflicts and duplicate fixes.
