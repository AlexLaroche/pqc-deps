import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../src/fetch/http';
import { checkPackage, isUnreachable } from '../src/identity';

vi.mock('../src/fetch/http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/fetch/http')>();
  return { ...actual, fetchText: vi.fn() };
});

const { fetchText } = await import('../src/fetch/http');
const mockFetch = vi.mocked(fetchText);

/** Answer each URL with a status: 200 returns a body, anything else throws like fetchText does. */
function respond(statusFor: (url: string) => number) {
  mockFetch.mockImplementation(async (url: string) => {
    const status = statusFor(url);
    if (status === 200) return { text: '{}', contentType: 'application/json' };
    throw new HttpError(`HTTP ${status} for ${url}`, status);
  });
}

afterEach(() => mockFetch.mockReset());

describe('isUnreachable', () => {
  it('treats network errors, timeouts, bot blocks and server errors as unreachable', () => {
    for (const d of [
      'fetch failed',
      'The operation was aborted due to timeout',
      'HTTP 401',
      'HTTP 403',
      'HTTP 429',
      'HTTP 503',
    ])
      expect(isUnreachable(d)).toBe(true);
  });

  it('keeps pages that are gone as failures', () => {
    for (const d of ['HTTP 404', 'HTTP 410', 'HTTP 400']) expect(isUnreachable(d)).toBe(false);
  });
});

describe('checkPackage', () => {
  it('passes a package the registry finds', async () => {
    respond(() => 200);
    await expect(checkPackage('maven', 'io.grpc:grpc-okhttp')).resolves.toEqual({
      what: 'maven package io.grpc:grpc-okhttp',
      ok: true,
    });
  });

  it('notes a rate-limited or failing registry instead of failing the package', async () => {
    for (const status of [429, 503]) {
      respond(() => status);
      const c = await checkPackage('maven', 'io.grpc:grpc-netty-shaded');
      expect(c.ok).toBe(true);
      expect(c.detail).toBe(`HTTP ${status}; unreachable, not counted`);
    }
  });

  it('fails a package the registry says does not exist', async () => {
    respond(() => 404);
    await expect(checkPackage('npm', 'no-such-package-here')).resolves.toEqual({
      what: 'npm package no-such-package-here',
      ok: false,
      detail: 'HTTP 404',
    });
  });

  it('does not call a Go package missing when the proxy could not answer', async () => {
    respond((url) => (url.includes('/x/crypto/@latest') ? 429 : 404));
    const c = await checkPackage('go', 'golang.org/x/crypto/mlkem');
    expect(c).toMatchObject({ ok: true, detail: 'HTTP 429; unreachable, not counted' });
  });

  it('still fails a Go package the proxy never finds', async () => {
    respond(() => 404);
    await expect(checkPackage('go', 'example.com/nope/pkg')).resolves.toMatchObject({
      ok: false,
      detail: 'not found on proxy.golang.org',
    });
  });
});
