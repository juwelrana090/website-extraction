#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { loadConfig, type ResolvedConfig } from '../config';
import { initLogger } from '../utils/logger';
import { clearAuth, hasStoredState, interactiveLogin } from '../authentication/auth';
import { Extractor, type RunOptions } from '../crawler/extractor';
import { Store } from '../storage/db';
import { generateAll } from '../documentation/generate';
import { runExport } from '../exporters/exporter';
import { openSession, newPage } from '../browser/session';
import { detectAuthRequired } from '../authentication/auth';

const say = (s: string) => console.log(s);

function load(cmd: Command): ResolvedConfig {
  const g = cmd.optsWithGlobals() as { config?: string };
  const cfg = loadConfig(g.config);
  initLogger(cfg.abs.logDir);
  return cfg;
}

function mods(o: Record<string, boolean | undefined>, interactions: boolean): RunOptions['modules'] {
  // Every module defaults to ON; pass --no-<x> to disable.
  return { screenshots: o.screenshots !== false, network: o.network !== false, assets: o.assets !== false, dom: true, interactions };
}

async function runExtraction(cmd: Command, o: Record<string, any>, discoverOnly: boolean): Promise<void> {
  const cfg = load(cmd);
  if (cfg.siteType === 'authenticated' && cfg.auth.mode === 'persistent' && !hasStoredState(cfg)) { console.error('No saved session. Run `login` first.'); process.exitCode = 2; return; }
  const ex = new Extractor(cfg);
  let stopping = false;
  process.on('SIGINT', () => { if (stopping) process.exit(130); stopping = true; say('\nStopping gracefully after the current route… (Ctrl+C again to force)'); ex.requestStop(); });
  const timer = setInterval(() => { const c = ex.db.routeCounts(); say(`  progress: ${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ')}`); }, 15000);
  try {
    const summary = await ex.run({
      resume: !!o.resume, discoverOnly,
      modules: mods(o, !discoverOnly && o.interactions !== false),
      interactive: process.stdin.isTTY === true, say,
      stopAfterRoutes: o.limit ? Number(o.limit) : undefined,
    });
    say(`\nStatus: ${summary.status}`);
    say(`Routes: ${JSON.stringify(summary.counts)} | screenshots ${summary.screenshots} | endpoints ${summary.endpoints} | assets ${summary.assets}`);
    summary.warnings.slice(0, 10).forEach((w) => say(`  warning: ${w}`));
    if (summary.status === 'auth-required') { say('Session expired. Run `login`, then `extract --resume`.'); process.exitCode = 3; }
    else if (summary.status === 'interrupted') say('Interrupted. Continue with `extract --resume`.');
    if (summary.status === 'completed' || summary.status === 'interrupted') {
      if (o.mobile !== false && !discoverOnly) { generateAll(cfg, ex.db, { mobile: true }); say(`Documentation written to ${cfg.abs.exportDir}`); }
      else if (discoverOnly) generateAll(cfg, ex.db);
    }
  } finally { clearInterval(timer); ex.db.db.close(); }
}

const program = new Command();
program.name('website-extraction').description('Authenticated web application extraction system (read-only, safe-by-default)').option('-c, --config <file>', 'config file (default config/default.config.json)').option('-p, --profile <name>', 'env profile, e.g. customer | admin (reads WX_<NAME>_BASE_URL from .env)').hook('preAction', (_c, a) => { const p = (a.optsWithGlobals() as { profile?: string }).profile; if (p) process.env.WX_PROFILE = p; });

program.command('login').description('Open a browser, log in manually (MFA ok) and save the session').action(async function (this: Command) {
  const cfg = load(this);
  await interactiveLogin(cfg, say);
});

program.command('inspect').description('Check that the saved session still works and show what the start page looks like').action(async function (this: Command) {
  const cfg = load(this);
  const session = await openSession(cfg, { headless: true });
  try {
    const page = await newPage(session, cfg);
    const resp = await page.goto(new URL(cfg.startPaths[0] ?? '/', cfg.baseUrl).toString(), { waitUntil: 'domcontentloaded', timeout: cfg.crawl.navigationTimeoutMs });
    await page.waitForTimeout(cfg.crawl.settleMs * 2);
    const reason = cfg.siteType === 'public' ? null : await detectAuthRequired(page, cfg, resp?.status());
    say(`URL: ${page.url()}\nTitle: ${await page.title()}\nHTTP: ${resp?.status()}`);
    say(cfg.siteType === 'public' ? 'Public site: no login needed.' : reason ? `Session NOT valid: ${reason}. Run \`login\`.` : 'Session looks valid.');
    if (reason) process.exitCode = 3;
  } finally { await session.close(); }
});

const addRun = (c: Command) => c.option('--resume', 'continue a previous run').option('--no-screenshots', 'skip screenshots').option('--no-network', 'skip network capture').option('--no-assets', 'skip asset download').option('--no-mobile', 'skip mobile specification').option('--no-interactions', 'skip safe UI-state interactions').option('--limit <n>', 'stop after N routes (testing)');
addRun(program.command('discover').description('Discover routes only (no interactions/mobile docs)')).action(async function (this: Command, o) { await runExtraction(this, o, true); });
addRun(program.command('extract').description('Full extraction: routes, screenshots, DOM, forms, network, assets, docs')).action(async function (this: Command, o) { await runExtraction(this, o, false); });

program.command('status').description('Show extraction progress').action(function (this: Command) {
  const cfg = load(this);
  if (!fs.existsSync(cfg.abs.database)) { say('No extraction database yet.'); return; }
  const s = new Store(cfg.abs.database);
  say(`Project: ${cfg.projectName}\nRoutes: ${JSON.stringify(s.routeCounts())}\nScreenshots: ${s.screenshotCount()}  Endpoints: ${s.endpointCount()}  Assets: ${s.assetCount()}  Requests: ${s.requestCount()}\nSaved session: ${hasStoredState(cfg) ? 'yes' : 'no'}\nSite type: ${cfg.siteType}`);
  s.db.close();
});

program.command('report').description('Regenerate documentation and mobile specification from stored data').action(function (this: Command) {
  const cfg = load(this);
  const s = new Store(cfg.abs.database);
  const { files } = generateAll(cfg, s, { mobile: true });
  say(`Generated ${files.length} files in ${cfg.abs.exportDir}`);
  s.db.close();
});

program.command('export').description('Create the final export (default: zip)').option('--format <fmt>', 'zip | dir', 'zip').action(async function (this: Command, o) {
  const cfg = load(this);
  const s = new Store(cfg.abs.database);
  try {
    const r = await runExport(cfg, s, { format: o.format === 'dir' ? 'dir' : 'zip', mobile: true, say });
    if (r.findings.length) {
      console.error('EXPORT ABORTED – possible secrets found:');
      r.findings.forEach((f) => console.error(`  ${f.file}: ${f.reason}`));
      process.exitCode = 4;
    } else say(`Export ready: ${r.zip ?? r.dir} (${r.files} files)`);
  } finally { s.db.close(); }
});

program.command('clean').description('Delete extraction output/database; --auth also removes saved login')
  .option('--auth', 'remove saved authentication state').option('--all', 'remove output and database').action(function (this: Command, o) {
    const cfg = load(this);
    if (o.auth) { const r = clearAuth(cfg); say(r.length ? `Removed: ${r.join(', ')}` : 'No saved authentication state.'); }
    if (o.all || !o.auth) {
      for (const f of [cfg.abs.exportDir, cfg.abs.database, `${cfg.abs.database}-wal`, `${cfg.abs.database}-shm`]) { fs.rmSync(f, { recursive: true, force: true }); say(`Removed: ${path.relative(process.cwd(), f)}`); }
    }
  });

program.parseAsync(process.argv).then(() => process.exit(process.exitCode ?? 0)).catch((e) => { console.error(`Error: ${e instanceof Error ? e.message : e}`); process.exit(1); });
