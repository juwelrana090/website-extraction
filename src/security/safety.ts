import { DEFAULT_EXCLUDE_URLS, type Config } from '../config';
import { compilePatterns } from '../utils/url';

/** Decides what the extractor may click / follow. Destructive or business-critical controls are only documented. */
export class SafetyPolicy {
  private deny: RegExp[];
  private opener: RegExp[];
  private excludeUrls: RegExp[];
  private include: RegExp[];

  constructor(private cfg: Config) {
    this.deny = compilePatterns(cfg.interactions.denyLabelPatterns);
    this.opener = compilePatterns(cfg.interactions.openerLabelPatterns);
    this.excludeUrls = compilePatterns([...DEFAULT_EXCLUDE_URLS, ...cfg.crawl.excludePatterns]);
    this.include = compilePatterns(cfg.crawl.includePatterns);
  }

  /** Returns the matching deny pattern or null when the label is safe. */
  deniedBy(...labels: Array<string | null | undefined>): string | null {
    const text = labels.filter(Boolean).join(' ');
    if (!text) return null;
    for (const re of this.deny) if (re.test(text)) return re.source;
    return null;
  }

  isOpenerLabel(label: string): boolean {
    return this.opener.some((re) => re.test(label));
  }

  /** Whether the crawler may navigate to this (already normalised, same-origin) URL. */
  urlAllowed(url: string): { ok: boolean; reason?: string } {
    let u: URL;
    try { u = new URL(url); } catch { return { ok: false, reason: 'invalid-url' }; }
    const target = u.pathname + u.search + u.hash;
    for (const re of this.excludeUrls) if (re.test(target)) return { ok: false, reason: `excluded:${re.source}` };
    if (this.include.length && !this.include.some((re) => re.test(target))) return { ok: false, reason: 'not-in-include-patterns' };
    return { ok: true };
  }
}

export function isMutatingMethod(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

export function isGraphqlMutation(body: string | null | undefined): boolean {
  if (!body) return false;
  return /"query"\s*:\s*"\s*mutation\b/i.test(body) || /^\s*mutation\b/i.test(body);
}

export function isGraphqlQuery(body: string | null | undefined): boolean {
  if (!body) return false;
  return /"query"\s*:\s*"\s*(query\b|\{)/i.test(body) && !isGraphqlMutation(body);
}
