// The visitor's sign-in session, as the Site sees it (v1.2.5): when it
// started, since setting up MFA needs a sign-in from the last 10 minutes, and
// whether it was ended everywhere, as resetting your own MFA does. Kept apart
// from the demo's saved state, so signing in isn't a change "Reset demo" undoes.

const KEY = 'obzly_demo_session';
/** mfa_services' freshSignInWindow. */
export const FRESH_SIGN_IN_MS = 10 * 60_000;

interface Session {
  signedInAt?: number;
  /** Every session was ended: calls with the old token get 401 until the next sign-in. */
  signedOut?: boolean;
}

let memory: Session = {};

function read(): Session {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Session) : {};
  } catch {
    return memory;
  }
}

function write(next: Session) {
  memory = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* blocked storage: kept in memory */
  }
}

/** A sign-in finished (the code step, or MFA set up while signing in). */
export const startSession = (now = Date.now()) => write({ signedInAt: now });

/** Whether a reload finds the visitor still signed in (v1.3.5's refresh cookie). */
export const hasSession = () => {
  const { signedInAt, signedOut } = read();
  return signedInAt !== undefined && !signedOut;
};

/** Signing out of this browser. */
export const endSession = () => write({ signedOut: read().signedOut });

/** Ends every session of the demo user (an MFA reset or a deactivation). */
export const endSessions = () => write({ ...read(), signedOut: true });

export const isSignedOut = () => !!read().signedOut;

/** Whether the session started within the last 10 minutes. */
export function isFreshSignIn(now = Date.now()): boolean {
  const at = read().signedInAt;
  return at !== undefined && !read().signedOut && now - at <= FRESH_SIGN_IN_MS;
}

/** Tests: forget the session. */
export const resetSession = () => write({});
