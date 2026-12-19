import { UserProfile } from '../types';

declare global {
  interface ImportMeta {
    readonly env?: Record<string, string>;
  }
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (res: {
              access_token?: string;
              expires_in?: number;
              error?: string;
              error_description?: string;
            }) => void;
            error_callback?: (err: { type: string; message?: string }) => void;
          }) => { requestAccessToken: (cfg?: { prompt?: string; hint?: string }) => void };
          revoke: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

// Public OAuth 2.0 Web Client ID (not a secret; protected by Authorized JS origins).
const DEFAULT_CLIENT_ID =
  '419509732026-8uvfhp17dagsgvsdsdnrj3o1ohfco622.apps.googleusercontent.com';

export const SCOPES: string[] = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

const DEFAULT_EXPIRY_S = 3599;
const EXPIRY_BUFFER_S = 180;
const AUTH_TIMEOUT_MS = 60_000;
const TOKEN_STORAGE_KEY = 'inkpage_oauth_token_v1';
const PROFILE_STORAGE_KEY = 'inkpage_user_profile_v1';

let tokenClient: { requestAccessToken: (cfg?: { prompt?: string; hint?: string }) => void } | null =
  null;
let inFlightRequest: Promise<string> | null = null;
let authInitialized = false;
let cachedAccessToken: string | null = null;
let tokenExpiryTime: number | null = null;
let pendingResolve: ((token: string) => void) | null = null;
let pendingReject: ((err: Error) => void) | null = null;

function restorePersistedToken(): void {
  if (typeof window === 'undefined' || cachedAccessToken) return;
  try {
    const raw = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { token?: string; expiresAt?: number };
    if (
      typeof parsed.token === 'string' &&
      parsed.token &&
      typeof parsed.expiresAt === 'number' &&
      Date.now() < parsed.expiresAt
    ) {
      cachedAccessToken = parsed.token;
      tokenExpiryTime = parsed.expiresAt;
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors (e.g., private browsing).
  }
}

export function loadSavedUserProfile(): UserProfile | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UserProfile>;
    if (typeof parsed.email === 'string' && parsed.email) {
      return {
        name: parsed.name || parsed.email,
        email: parsed.email,
        picture: parsed.picture,
      };
    }
  } catch {
    // Ignore storage errors.
  }
  return null;
}

export function saveUserProfile(profile: UserProfile | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (profile && profile.email) {
      window.localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
    } else {
      window.localStorage.removeItem(PROFILE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

function resolveClientId(): string {
  const envId = import.meta.env?.VITE_GOOGLE_CLIENT_ID?.trim();
  if (envId && !envId.startsWith('YOUR_CLIENT_ID')) return envId;
  return DEFAULT_CLIENT_ID;
}

export function setAccessToken(token: string, expiresInSeconds = DEFAULT_EXPIRY_S): void {
  cachedAccessToken = token;
  tokenExpiryTime = Date.now() + Math.max(60, expiresInSeconds - EXPIRY_BUFFER_S) * 1000;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(
        TOKEN_STORAGE_KEY,
        JSON.stringify({ token, expiresAt: tokenExpiryTime })
      );
    }
  } catch {
    // Ignore storage errors.
  }
}

export function initGoogleAuth(clientId = resolveClientId()): void {
  restorePersistedToken();
  if (authInitialized || typeof window === 'undefined' || !window.google?.accounts?.oauth2) return;
  if (!clientId) return;

  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: SCOPES.join(' '),
    callback: (res) => {
      const [resolve, reject] = [pendingResolve, pendingReject];
      pendingResolve = pendingReject = null;
      if (res.error) return reject?.(new Error(res.error_description || res.error));
      if (!res.access_token) return reject?.(new Error('No access_token returned by Google.'));
      if (!resolve) return;
      setAccessToken(res.access_token, res.expires_in || DEFAULT_EXPIRY_S);
      resolve(res.access_token);
    },
    error_callback: (err) => {
      const reject = pendingReject;
      pendingResolve = pendingReject = null;
      reject?.(new Error(err.message || err.type || 'popup_closed_or_blocked'));
    },
  });
  authInitialized = true;
}

export function hasValidAccessToken(): boolean {
  restorePersistedToken();
  return Boolean(cachedAccessToken && tokenExpiryTime && Date.now() < tokenExpiryTime);
}

export function clearAccessToken(): void {
  cachedAccessToken = tokenExpiryTime = null;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
  const reject = pendingReject;
  pendingResolve = pendingReject = inFlightRequest = null;
  reject?.(new Error('Authentication cleared'));
}

export function revokeAccessToken(): void {
  const token = cachedAccessToken;
  clearAccessToken();
  saveUserProfile(null);
  if (token && typeof window !== 'undefined' && window.google?.accounts?.oauth2) {
    window.google.accounts.oauth2.revoke(token, () => {});
  }
}

export async function getAccessToken(
  options: { interactive?: boolean; prompt?: string; hint?: string } = { interactive: true }
): Promise<string> {
  if (hasValidAccessToken() && cachedAccessToken) return cachedAccessToken;
  if (!options.interactive) throw new Error('Not authenticated');
  if (!authInitialized) initGoogleAuth();
  if (!tokenClient) {
    throw new Error('Google 登入腳本尚未載入完成，請稍候 1 秒再試或重新整理頁面。');
  }
  if (inFlightRequest) return inFlightRequest;

  const client = tokenClient;
  inFlightRequest = new Promise<string>((resolve, reject) => {
    const tid = window.setTimeout(() => {
      if (!pendingReject) return;
      pendingResolve = pendingReject = inFlightRequest = null;
      reject(new Error('登入視窗逾時，請再試一次。'));
    }, AUTH_TIMEOUT_MS);

    pendingResolve = (t) => {
      window.clearTimeout(tid);
      inFlightRequest = null;
      resolve(t);
    };
    pendingReject = (e) => {
      window.clearTimeout(tid);
      inFlightRequest = null;
      reject(e);
    };
    try {
      const cfg: { prompt?: string; hint?: string } = {};
      if (options.prompt !== undefined) cfg.prompt = options.prompt;
      if (options.hint) cfg.hint = options.hint;
      client.requestAccessToken(cfg);
    } catch (err) {
      window.clearTimeout(tid);
      pendingResolve = pendingReject = inFlightRequest = null;
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
  return inFlightRequest;
}

export async function fetchWorkspaceApi<T = unknown>(
  url: string,
  init: RequestInit = {},
  options: { interactive?: boolean } = { interactive: false }
): Promise<T> {
  const token = await getAccessToken({ interactive: options.interactive });
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    clearAccessToken();
    throw new Error('401 Unauthorized: 登入授權已過期，請重新登入。');
  }
  if (!res.ok) {
    throw new Error(`Google API 錯誤 (${res.status}): ${(await res.text()) || res.statusText}`);
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

export async function fetchUserProfile(): Promise<UserProfile> {
  const data = await fetchWorkspaceApi<{
    name?: string;
    email?: string;
    picture?: string;
  }>('https://www.googleapis.com/oauth2/v3/userinfo', {}, { interactive: false });

  return {
    name: data.name || data.email || '已登入使用者',
    email: data.email || '',
    picture: data.picture,
  };
}
