# website-extraction

Read-only, safe-by-default extraction of an **authorized** authenticated web app (built for the CURA NGX React SPA)
into a framework-neutral, AI-friendly engineering reference for documenting, extending or rebuilding the app: routes, screenshots, DOM, forms, API traffic,
assets, observable workflows and generated application specifications.

> Use only on systems you are authorized to access. The tool never bypasses CAPTCHA/MFA/security controls, never
> stores or types credentials, and never clicks destructive controls.

## What it does (all implemented and covered by tests against a local mock app)
- **Auth** – Mode A: persistent Playwright browser, you log in manually (MFA/SSO ok), session saved to `auth/storage-state.json` (chmod 0600, git-ignored). Mode B: attach to your own Chrome via CDP (`auth.mode = "cdp"`). Session expiry is detected (login redirect / password form / 401) → run pauses (`auth-required`) and is resumable.
- **Route discovery** – BFS with URL normalization, dedupe, depth/max-route limits, include/exclude patterns, same-origin only, retries, timeouts, redirect + SPA history detection, SQLite checkpoints/resume. Also **click-probes** non-anchor sidebar items (MUI list buttons), expandable menus and landing-page tiles.
- **UI states** – tabs, accordions, dropdowns, modals/drawers, pagination, sorting are opened/closed and screenshotted (safe subset only).
- **Safety** – deny-label list (delete, approve, reject, submit, save, pay, logout…), mutating requests and GraphQL mutations aborted, JS dialogs dismissed, downloads cancelled. Dangerous controls are only **documented** (`blockedControls`). No form is ever submitted.
- **Screenshots** – desktop 1920×1080, tablet 768×1024, mobile 390×844; full-page + viewport; state shots; pixel-hash dedupe; password fields masked.
- **DOM/forms** – `dom.json`, `dom.html`, `forms.json`, tables, headings, UI patterns. (This is *not* the React component tree or TSX source – that is not recoverable from a browser.)
- **Network** – sanitized HAR, endpoint registry (path normalization, REST/GraphQL/auth/upload/pagination/sort/filter flags), inferred request/response schemas, redacted samples, `api-documentation.md`.
- **Assets** – categorized, de-duplicated by SHA-256, manifest linked to routes; source-map exposure probe (status only).
- **Documentation outputs** – `application-specification.md`, `screen-specifications/`, `component-inventory.md`, `navigation-map.md`, `api-integration-map.md`, workflows JSON.
- **Export** – ZIP with predictable layout; export **aborts** if stored session secrets / JWT / Bearer values are found.

## Install
```powershell
cd website-extraction
npm install            # also downloads Chromium (postinstall)
npm run build
npx playwright install chromium   # if postinstall was skipped
```
macOS/Linux commands are identical. Windows PowerShell: use the same commands; paths in config use `/` and work on Windows.

## Use
### Web dashboard (easiest)
```powershell
npm run dev      # or: npm start  – builds, starts the dashboard and opens http://127.0.0.1:4173
```
Buttons: Login → (log in in the opened browser) → "I'm logged in – save session" → Discover → Extract → Export. Live log, route table with screenshot thumbnails, counters and the ZIP download are shown there. Change the port with `PORT=5000`.

### CLI
```powershell
node dist/cli/index.js login          # browser opens → log in manually → press ENTER in terminal
node dist/cli/index.js inspect        # verify the saved session
node dist/cli/index.js discover       # routes only
node dist/cli/index.js extract        # everything (add --resume to continue; --no-screenshots --no-network --no-assets --no-mobile to skip)
node dist/cli/index.js status
node dist/cli/index.js report         # regenerate docs from stored data
node dist/cli/index.js export --format zip
node dist/cli/index.js clean --auth   # remove saved login   (clean --all removes output + DB)
```
(`npm start -- extract --resume` also works.) Ctrl+C stops gracefully after the current route; resume with `--resume`.

## Configuration
`config/default.config.json` (Zod-validated). Put local overrides in `config/local.config.json` (git-ignored). Key fields: `baseUrl`, `startPaths`, `crawl.*` (maxDepth, maxRoutes, include/excludePatterns, retries), `viewports`, `interactions`, `safety` deny labels, `redaction` (`config/redaction.config.json`), `auth.mode` (`persistent`|`cdp`).

CDP mode: start Chrome with `--remote-debugging-port=9222`, log in there, set `"auth": {"mode": "cdp"}`.

## Output layout (`exports/<project>/`)
`routes/<id>/{route.json,dom.json,dom.html,forms.json,interactions.json,api-requests.json,page-notes.md,screenshot-*.png,states/}`,
`api/{endpoints.json,request-schemas/,response-samples/,api-documentation.md}`, `assets/{images,icons,fonts,css,js,asset-manifest.json}`,
`workflows/`, `network/network.har`, `documentation/`, `route-manifest.json`, `sitemap.json`, `project-info.json`; plus `exports/<project>.zip`.

## Tests
```powershell
npm test
```
Unit tests (URL normalization, redaction, config validation, schema inference, safety, endpoint classification, route dedupe/resume store, asset categories) and Playwright end-to-end tests against `tests/mock` (discovery incl. non-anchor menus, no mutating calls ever made, screenshots in 3 viewports, DOM/forms, endpoints, asset dedupe, docs, export without secrets, secret scanner, auth expiry → resume, interrupt → resume).

## Known limitations
- Screenshots, DOM/HTML and API samples can contain **confidential business data** – treat exports accordingly.
- `auth/storage-state.json` is plaintext (file mode 0600 only); delete with `clean --auth`.
- Only what the logged-in role can reach is captured; backend rules, role differences and results of un-executed actions are **unverified**.
- DOM ≠ React component tree/TSX; source maps are only probed, never downloaded.
- Screen-type classification and layout suggestions are heuristics – review them.
- Tested against the local mock app and Playwright Chromium; the live CURA site has **not** been crawled by this build – run `login` + `discover` first and tune `crawl.*` / deny labels.

## Master blueprint, insights and "Run everything"

After `report`/`export` the export root contains:

- `APP_BLUEPRINT.md` – the single English hand-off file: routes, navigation, API client + endpoint catalog, inferred TypeScript models, dynamic-field sources, live-update behaviour, full per-screen specs, unverified items and a build order. Claims are tagged observed / inferred / unverified.
- `blueprint.json` – the same content, machine-readable.
- `insights.json` – detected metadata-driven forms/grids (which API returns field definitions, column→API-field mapping, dropdown lookups), plus polling/WebSocket/SSE and refetch-after-interaction findings.

`crawl.observeMs` (default 6000) makes the crawler idle on each route so polling intervals and sockets can be observed.

The dashboard's **Run everything** button runs login → (you press "I'm logged in") → extract (resumable) → report → export ZIP, and shows download links for the blueprint and ZIP.

## `.env` configuration and profiles (customer / admin)

Copy `.env.example` → `.env` (git-ignored) and set the URLs. No config JSON editing needed.

```bash
node dist/cli/index.js --profile customer login     # log in manually as a customer
node dist/cli/index.js --profile customer extract
node dist/cli/index.js --profile admin login        # separate session, DB and exports/<project>/
node dist/cli/index.js --profile admin extract
WX_PROFILE=admin npm start                          # dashboard for the admin profile
```

Profile `X` reads `WX_X_BASE_URL`, `WX_X_START_PATHS`, `WX_X_PROJECT_NAME`, `WX_X_LOGIN_URL_PATTERNS` (any name works, e.g. `WX_PROFILE=agent`).
Each profile keeps its own `auth/storage-state.<project>.json` and `database/<project>.sqlite`. Generic overrides
(`WX_BASE_URL`, `WX_START_PATHS`, `WX_MAX_ROUTES`, `WX_DENY_LABELS`, …) are listed in `.env.example` and win over everything.
Precedence: shell env > `.env` > `config/local.config.json` > `config/default.config.json`.

## Site type: authenticated vs public

Set what kind of site you are extracting:

| `siteType` | Meaning | Behaviour |
|---|---|---|
| `authenticated` (default) | login required | you log in manually (`login`), session is saved and reused; run pauses if the session expires |
| `public` | open / anonymous pages | no login step, no saved session is read or written; a page that turns out to be behind a login wall is recorded as *failed* (not a pause) and the crawl continues |

Where to set it (highest priority first): shell/`.env` (`WX_SITE_TYPE`, or per profile `WX_CUSTOMER_SITE_TYPE`) →
the dashboard **Site type** dropdown (saved to `config/local.config.json`; disabled when an env var locks it) →
`"siteType"` in `config/default.config.json`.

## Dashboard (multi-website control center)

```bash
npm run build && npm run ui      # or: node dist/ui/server.js  (PORT=4173, NO_OPEN=1 to skip opening the browser)
```

- **Websites list** – add a website (name + URL) and one or more **panels** (e.g. *Admin*, *Customer*, *Public*). Every panel is an independent target with its own saved login, database and `exports/<site>-<panel>/` folder, so roles never mix.
- **Connect → track** – press *Connect / Login* on a panel (a browser opens, you log in manually, then click **I'm logged in**), then *Start*. Public panels need no login.
- **Parallel tracking** – many panels run at once (`WX_MAX_PARALLEL`, default 4). *Start all* / *Stop all* act on every panel.
- **Live monitor** – progress bar, pages found/extracted/pending/failed, rate and ETA, live log, and a filterable, paginated page list with screenshots and page notes.
- **History & separation** – *Archive* moves a panel's current data to `archive/<project>/<timestamp>/` so the next run starts clean; *Delete data* wipes it; archives can be deleted individually. Run history is in `data/history.json`.
- State lives in `data/sites.json` (git-ignored, with `archive/`). The first launch imports your existing default-config project automatically.
