// The demo's fetch interceptor (entry.ts loads it before the app): answers
// the app's API calls in the browser from generated sample data, so the real
// UI runs on a static host with no server.
import { mountDemoBanner } from './DemoBanner';
import { buildRouter } from './handlers';
import { json } from './lib/http';
import { DemoError, type DemoRequest } from './router';
import { isSignedOut } from './seed/session';
import { prefillSignIn } from './signInPrefill';
import { resetDemo } from './store';

const router = buildRouter();
const realFetch = window.fetch.bind(window);

// Matches /api/v1/<path> and a control plane's /sites/<id>/api/v1/<path>.
const API_PATH = /^(?:\/sites\/([^/]+))?\/api\/v1(\/.*)?$/;

const SIGN_OUT_PATHS = ['/users/logout', '/users/session/end'];

async function readBody(init: RequestInit | undefined, request: Request | undefined) {
  const raw = init?.body ?? (request ? await request.clone().text() : undefined);
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function hasToken(init: RequestInit | undefined, request: Request | undefined): boolean {
  try {
    return !!new Headers(init?.headers ?? request?.headers).get('Authorization');
  } catch {
    return false;
  }
}

async function demoFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : undefined;
  const url = new URL(request ? request.url : String(input), window.location.href);
  const match = url.origin === window.location.origin ? API_PATH.exec(url.pathname) : null;
  if (!match) return realFetch(input, init);

  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const path = match[2] ?? '/';
  // Every session was ended (resetting your own MFA): the old token is refused,
  // and the app goes back to sign-in. Sign-in calls carry no token.
  if (isSignedOut() && !SIGN_OUT_PATHS.includes(path) && hasToken(init, request)) {
    return json({ error: 'invalid or expired token' }, 401);
  }
  const route = router.match(method, path);
  if (!route) {
    console.info(`[demo] no handler for ${method} ${path}`);
    return json({ message: 'Not available in the demo. Install Obzly to use this.' }, 403);
  }
  const req: DemoRequest = {
    method,
    path,
    params: route.params,
    query: url.searchParams,
    body: await readBody(init, request),
    signal: init?.signal ?? request?.signal,
    siteId: match[1] ? decodeURIComponent(match[1]) : undefined,
  };
  try {
    // A short, varied delay so loading states look like a real server.
    await new Promise((resolve) => setTimeout(resolve, 40 + Math.random() * 120));
    const result = await route.handler(req);
    if (result instanceof Response) return result;
    return json(result ?? {});
  } catch (error) {
    if (error instanceof DemoError)
      return json({ message: error.message, error: error.message }, error.status);
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    console.error('[demo] handler failed', method, path, error);
    // A 4xx, so apiHelper shows the message instead of retrying for 30 s.
    return json({ message: error instanceof Error ? error.message : String(error) }, 422);
  }
}

/** "Reset demo": undo the visitor's changes; a signed-in visitor stays signed in. */
export function restartDemo() {
  resetDemo();
  window.location.reload();
}

// Visitors start on the app's sign-in page; signInPrefill fills it in.
export function installDemo() {
  window.fetch = demoFetch;
  mountDemoBanner();
  prefillSignIn();
}

installDemo();
