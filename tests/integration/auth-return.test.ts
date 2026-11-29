import { afterEach, describe, expect, it, vi } from 'vitest';
import { authHrefFromHere, safeAuthReturnTo } from '../../client/src/lib/auth-return';

describe('authentication return destination', () => {
  it('preserves the local destination with its query and fragment', () => {
    expect(safeAuthReturnTo('/proposals/new?kind=poll#answers')).toBe('/proposals/new?kind=poll#answers');
    expect(safeAuthReturnTo('/surveys/42/edit')).toBe('/surveys/42/edit');
  });

  it('falls back for external, malformed and authentication-loop destinations', () => {
    for (const destination of [undefined, null, '', 'https://other.example/path', '//other.example/path', '/\\other.example/path', 'javascript:alert(1)', '/feed\n', '/auth?returnTo=/auth', '/auth/google']) {
      expect(safeAuthReturnTo(destination)).toBe('/feed');
    }
  });

  it('resolves local dot segments without losing the requested workflow', () => {
    expect(safeAuthReturnTo('/communities/../proposals/new?kind=poll')).toBe('/proposals/new?kind=poll');
  });
});

describe('sign-in link from the current page', () => {
  const at = (pathname: string, search = '', hash = '') =>
    vi.stubGlobal('window', { location: { pathname, search, hash } });
  afterEach(() => vi.unstubAllGlobals());

  it('brings a person back to the shared page they opened', () => {
    at('/proposals/42', '?tab=vote', '#ballot');
    expect(authHrefFromHere()).toBe('/auth?returnTo=%2Fproposals%2F42%3Ftab%3Dvote%23ballot');
    at('/invite/abc123');
    expect(authHrefFromHere('register')).toBe('/auth?tab=register&returnTo=%2Finvite%2Fabc123');
  });

  it('adds no destination from the front page or the sign-in page itself', () => {
    at('/');
    expect(authHrefFromHere()).toBe('/auth');
    expect(authHrefFromHere('register')).toBe('/auth?tab=register');
    at('/auth', '?returnTo=/x');
    expect(authHrefFromHere()).toBe('/auth');
  });
});
