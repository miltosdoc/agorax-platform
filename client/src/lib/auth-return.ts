/** Keep sign-in destinations inside the app and preserve their query/hash. */
export function safeAuthReturnTo(value: string | null | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return '/feed';
  try {
    const url = new URL(value, 'https://agorax.invalid');
    if (url.origin !== 'https://agorax.invalid' || url.pathname === '/auth' || url.pathname.startsWith('/auth/')) return '/feed';
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return '/feed';
  }
}

/**
 * Link to the sign-in page that brings the person back to where they are now
 * (a shared proposal, invite or community) once they have signed in or
 * registered. From the front page there is nowhere to come back to, so the
 * sign-in page's default (/feed) applies.
 */
export function authHrefFromHere(tab?: 'register'): string {
  const params = new URLSearchParams();
  if (tab) params.set('tab', tab);
  if (typeof window !== 'undefined') {
    const { pathname, search, hash } = window.location;
    const here = `${pathname}${search}${hash}`;
    if (pathname !== '/' && safeAuthReturnTo(here) === here) params.set('returnTo', here);
  }
  const qs = params.toString();
  return qs ? `/auth?${qs}` : '/auth';
}
