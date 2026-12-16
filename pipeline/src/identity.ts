/**
 * Check the identity metadata of catalog entries against the real world:
 * the GitHub repo exists (and isn't archived/renamed), homepage and watched
 * URLs respond, and every package name exists in its registry.
 *
 *   npm run identity -- [<id> ...]      (default: all entries)
 * Exits 1 if anything is missing.
 */
import { join } from 'node:path';
import type { Library, Registry } from '@pqc-deps/core';
import { loadLibrariesFromDir, REPO_ROOT } from '@pqc-deps/core/node';
import { githubRepo } from './fetch/github';
import { fetchText, githubJson, HttpError } from './fetch/http';

type Check = { what: string; ok: boolean; detail?: string };

/** Go module proxy escaping: uppercase letters become "!" + lowercase. */
const goEscape = (m: string) => m.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);

async function exists(url: string): Promise<{ ok: boolean; detail?: string; body?: string }> {
  try {
    const { text } = await fetchText(url, { timeoutMs: 20_000 });
    return { ok: true, body: text };
  } catch (e) {
    return {
      ok: false,
      detail: e instanceof HttpError ? `HTTP ${e.status}` : (e as Error).message,
    };
  }
}

/**
 * A homepage, watch URL or registry lookup that can't be reached right now (a
 * network error, a timeout, a bot block, a rate limit or a server error) says
 * nothing about whether the page moved or the package exists, so it is reported
 * as a note. Only 404, 410 and other client errors fail.
 */
export function isUnreachable(detail: string | undefined): boolean {
  const m = /^HTTP (\d{3})$/.exec(detail ?? '');
  if (!m) return true;
  const status = Number(m[1]);
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

/** A lookup result; `definite` marks a "not there" that a retry can't change. */
type Lookup = { ok: boolean; detail?: string; definite?: boolean };

/** Turn a lookup into a check, counting only a definite "not there" as a failure. */
function lookupCheck(what: string, r: Lookup): Check {
  if (r.ok) return { what, ok: true, ...(r.detail ? { detail: r.detail } : {}) };
  if (!r.definite && isUnreachable(r.detail))
    return { what, ok: true, detail: `${r.detail}; unreachable, not counted` };
  return { what, ok: false, ...(r.detail ? { detail: r.detail } : {}) };
}

export async function checkPackage(registry: Registry, name: string): Promise<Check> {
  const what = `${registry} package ${name}`;
  return lookupCheck(what, await lookupPackage(registry, name));
}

async function lookupPackage(registry: Registry, name: string): Promise<Lookup> {
  switch (registry) {
    case 'npm': {
      return exists(`https://registry.npmjs.org/${name.replace(/\//g, '%2F')}`);
    }
    case 'pypi': {
      return exists(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
    }
    case 'cargo': {
      return exists(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`);
    }
    case 'go': {
      // A package path inside a module isn't itself on the proxy; walk up to find its module.
      const parts = name.split('/');
      let unreachable: string | undefined;
      for (let n = parts.length; n >= 3; n--) {
        const mod = parts.slice(0, n).join('/');
        const r = await exists(`https://proxy.golang.org/${goEscape(mod)}/@latest`);
        if (r.ok)
          return {
            ok: true,
            ...(n < parts.length ? { detail: `package inside module ${mod}` } : {}),
          };
        if (isUnreachable(r.detail)) unreachable ??= r.detail;
      }
      // If any lookup on the way up couldn't be answered, "not found" isn't proven.
      return unreachable
        ? { ok: false, detail: unreachable }
        : { ok: false, detail: 'not found on proxy.golang.org', definite: true };
    }
    case 'maven': {
      const [g, a] = name.split(':');
      return exists(
        `https://repo1.maven.org/maven2/${g!.replace(/\./g, '/')}/${a}/maven-metadata.xml`,
      );
    }
    case 'nuget': {
      return exists(`https://api.nuget.org/v3-flatcontainer/${name.toLowerCase()}/index.json`);
    }
  }
}

export async function checkIdentity(lib: Library): Promise<Check[]> {
  const checks: Check[] = [];
  const repo = githubRepo(lib);
  if (repo) {
    try {
      const r = await githubJson<{ full_name: string; archived: boolean }>(`/repos/${repo}`);
      const renamed = r.full_name.toLowerCase() !== repo.toLowerCase();
      checks.push({
        what: `GitHub repo ${repo}`,
        ok: !r.archived,
        ...(r.archived
          ? { detail: 'archived' }
          : renamed
            ? { detail: `moved to ${r.full_name}` }
            : {}),
      });
    } catch (e) {
      checks.push({
        what: `GitHub repo ${repo}`,
        ok: false,
        detail: e instanceof HttpError ? `HTTP ${e.status}` : (e as Error).message,
      });
    }
  } else if (lib.repo) {
    const r = await exists(lib.repo);
    checks.push({ what: `repo ${lib.repo}`, ok: r.ok, ...(r.detail ? { detail: r.detail } : {}) });
  }
  for (const url of [lib.homepage, ...(lib.pipeline?.watch_urls ?? [])].filter(
    Boolean,
  ) as string[]) {
    const what = url === lib.homepage ? `homepage ${url}` : `watch URL ${url}`;
    checks.push(lookupCheck(what, await exists(url)));
  }
  for (const [reg, names] of Object.entries(lib.package_names) as Array<[Registry, string[]]>) {
    for (const n of names) checks.push(await checkPackage(reg, n));
  }
  return checks;
}

async function main() {
  const ids = process.argv.slice(2);
  const { libraries } = loadLibrariesFromDir(join(REPO_ROOT, 'data', 'libraries'));
  const targets = ids.length ? libraries.filter((l) => ids.includes(l.id)) : libraries;
  let failures = 0;
  for (const lib of targets) {
    const checks = await checkIdentity(lib);
    const bad = checks.filter((c) => !c.ok);
    const notes = checks.filter((c) => c.ok && c.detail);
    failures += bad.length;
    console.log(`${bad.length ? '✗' : '✓'} ${lib.id} (${checks.length} checks)`);
    for (const c of [...bad, ...notes])
      console.log(`    ${c.ok ? 'note' : 'FAIL'}: ${c.what}${c.detail ? ` (${c.detail})` : ''}`);
  }
  console.log(
    `\n${failures} failing check(s) across ${targets.length} entr${targets.length === 1 ? 'y' : 'ies'}.`,
  );
  process.exitCode = failures ? 1 : 0;
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('src/identity.ts')) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
