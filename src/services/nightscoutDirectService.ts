// deno-lint-ignore-file no-explicit-any
// Direct Nightscout client — bypasses the Supabase edge function proxy and
// talks to the Nightscout instance straight from the browser. Enabled via
// VITE_NIGHTSCOUT_DIRECT. Mirrors the request contract of makeProxyRequest in
// ./nightscoutService.ts so callers can swap between proxy and direct mode
// without any other changes.

import { debugError, debugLog, debugWarn } from '../utils/logger';
import { createAsyncRequestCache } from '../utils/asyncRequestCache';
import {
  AuthError,
  BadResponseError,
  RateLimitedError,
  TimeoutError,
  isNightscoutError
} from '../utils/nightscoutErrors';

const MAX_RETRIES = 5;
const INITIAL_RETRY_DELAY = 2000;
const MAX_RETRY_DELAY = 32000;
const DIRECT_REQUEST_TIMEOUT_MS = 45_000;

const NIGHTSCOUT_DIRECT_CACHE_TTL_MS = 10_000;
const directRequestCache = createAsyncRequestCache<unknown>({
  defaultTtlMs: NIGHTSCOUT_DIRECT_CACHE_TTL_MS,
  maxEntries: 250
});

const hashStringForCacheKey = (value: string): string => {
  // Non-cryptographic hash for cache key compaction.
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
};

const getRequestCacheTtlMs = (normalizedPath: string): number => {
  const p = normalizedPath.toLowerCase();
  if (p.includes('/profile')) return 5 * 60_000;
  if (p.includes('/devicestatus')) return 30_000;
  if (p.includes('/status')) return 30_000;
  if (p.includes('/entries')) return 15_000;
  if (p.includes('/treatments')) return 15_000;
  return NIGHTSCOUT_DIRECT_CACHE_TTL_MS;
};

const formatUrl = (url: string): string => {
  if (!url?.trim()) {
    throw new Error('Please configure your Nightscout URL in Settings');
  }

  let formattedUrl = url.trim();

  try {
    if (!formattedUrl.match(/^https?:\/\//)) {
      formattedUrl = `https://${formattedUrl}`;
    }

    formattedUrl = formattedUrl.split(/[?#]/)[0];

    const urlObj = new URL(formattedUrl);
    if (!urlObj.hostname) {
      throw new Error('Invalid hostname in URL');
    }

    return urlObj.origin + (urlObj.pathname === '/' ? '' : urlObj.pathname.replace(/\/+$/, ''));
  } catch (error) {
    throw new Error(`Invalid Nightscout URL: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
};

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) {
    reject(new DOMException(String(signal.reason || 'Aborted'), 'AbortError'));
    return;
  }

  const timeoutId = setTimeout(() => {
    if (signal) signal.removeEventListener('abort', onAbort);
    resolve();
  }, ms);

  const onAbort = () => {
    clearTimeout(timeoutId);
    reject(new DOMException(String(signal?.reason || 'Aborted'), 'AbortError'));
  };

  if (signal) signal.addEventListener('abort', onAbort, { once: true });
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const detectApiVersionFromPath = (path: string): 'v1' | 'v3' => {
  if (path.includes('/api/v3/')) return 'v3';
  return 'v1';
};

// Preserve base pathname so Nightscout instances hosted under a subpath work
// (e.g. https://example.com/nightscout + /api/v1/entries).
const buildBaseUrl = (validatedUrl: string): { origin: string; basePath: string } => {
  const baseUrl = new URL(validatedUrl);
  const basePath = baseUrl.pathname === '/' ? '' : baseUrl.pathname.replace(/\/+$/, '');
  return { origin: baseUrl.origin, basePath };
};

// Auth strategy differs by API version (see performDirectFetch):
//   v1 → append ?token=<accessToken> as a query parameter. Nightscout's v1
//        middleware calls authorization.authorize(accessToken) which exchanges
//        it internally into a JWT. This is CORS-simple (no custom headers) so
//        GET requests skip preflight.
//   v3 → v3's security layer only reads Authorization: Bearer <JWT> and runs
//        it through enclave.verifyJWT, so a raw access token in the Bearer
//        header is rejected with "Bad access token or JWT". We first call the
//        unauthenticated endpoint GET /api/v2/authorization/request/<token>
//        to exchange the access token for a short-lived JWT, cache it, and
//        send Bearer <JWT> on the actual v3 call.
const buildTargetUrl = (
  validatedUrl: string,
  normalizedPath: string,
  queryToken?: string
): string => {
  const { origin, basePath } = buildBaseUrl(validatedUrl);
  let target = `${origin}${basePath}${normalizedPath}`;

  if (queryToken) {
    const separator = normalizedPath.includes('?') ? '&' : '?';
    target += `${separator}token=${encodeURIComponent(queryToken)}`;
  }

  return target;
};

const parseErrorResponse = (responseText: string): string => {
  try {
    const errorData = JSON.parse(responseText);
    return errorData.message || errorData.error || 'Unknown error occurred';
  } catch {
    return responseText || 'Failed to parse error response';
  }
};

// --- v3 JWT exchange & cache ---------------------------------------------

interface JwtCacheEntry {
  jwt: string;
  expiresAt: number; // epoch ms
}

// Keyed by `${validatedUrl}|${hash(accessToken)}` so tokens never appear in keys.
const v3JwtCache = new Map<string, JwtCacheEntry>();

const jwtCacheKey = (validatedUrl: string, accessToken: string): string =>
  `${validatedUrl}|${hashStringForCacheKey(accessToken)}`;

// Base64url-decode the JWT payload and read the exp claim. No signature
// verification — we only need expiry for client-side cache TTL.
const decodeJwtExpiryMs = (jwt: string): number | null => {
  try {
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '==='.slice((base64.length + 3) % 4);
    const payload = JSON.parse(atob(padded));
    if (typeof payload.exp === 'number') return payload.exp * 1000;
  } catch {
    // ignore — fall through to default TTL
  }
  return null;
};

const exchangeAccessTokenForJwt = async (
  validatedUrl: string,
  accessToken: string,
  signal?: AbortSignal
): Promise<string> => {
  const { origin, basePath } = buildBaseUrl(validatedUrl);
  const exchangeUrl = `${origin}${basePath}/api/v2/authorization/request/${encodeURIComponent(accessToken)}`;

  debugLog('🔐 Exchanging Nightscout access token for JWT (direct)');

  const response = await fetch(exchangeUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
    credentials: 'omit'
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    const status = response.status;
    const message = parseErrorResponse(errorText);
    if (status === 401 || status === 403 || status === 404) {
      // 404 here means the access token is unknown to the server.
      throw new AuthError(
        `Failed to exchange access token for JWT: ${message}`,
        { status, cause: errorText }
      );
    }
    throw new BadResponseError(
      `JWT exchange failed with HTTP ${status}: ${message}`,
      { status, retryable: status >= 500, cause: errorText }
    );
  }

  const responseText = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    throw new BadResponseError('JWT exchange returned non-JSON response', {
      retryable: true,
      cause: responseText.substring(0, 200)
    });
  }

  const jwt = isRecord(parsed) && typeof parsed.token === 'string' ? parsed.token : null;
  if (!jwt) {
    throw new AuthError('JWT exchange did not return a token', {
      status: 401,
      cause: responseText.substring(0, 200)
    });
  }

  return jwt;
};

const getV3Jwt = async (
  validatedUrl: string,
  accessToken: string,
  forceRefresh: boolean,
  signal?: AbortSignal
): Promise<string> => {
  const key = jwtCacheKey(validatedUrl, accessToken);
  const now = Date.now();

  if (!forceRefresh) {
    const entry = v3JwtCache.get(key);
    // Refresh 30s before actual expiry to avoid race conditions.
    if (entry && entry.expiresAt > now + 30_000) {
      return entry.jwt;
    }
  } else {
    v3JwtCache.delete(key);
  }

  const jwt = await exchangeAccessTokenForJwt(validatedUrl, accessToken, signal);
  const exp = decodeJwtExpiryMs(jwt);
  // Conservative fallback: 15 minutes if we can't parse expiry.
  const expiresAt = exp ?? now + 15 * 60_000;
  v3JwtCache.set(key, { jwt, expiresAt });
  return jwt;
};

// API v3 wraps data in { status, result } and some deployments nest further
// into { result: { data: [...] } } or { result: { result: [...] } }.
const unwrapV3Envelope = (data: unknown): unknown => {
  if (!isRecord(data) || Array.isArray(data)) return data;

  if (data.result !== undefined) {
    let normalized: unknown = data.result;
    if (isRecord(normalized) && !Array.isArray(normalized)) {
      if (normalized.data !== undefined) normalized = normalized.data;
      else if (normalized.result !== undefined) normalized = normalized.result;
    }
    return normalized;
  }

  // Surface API v3 error envelopes as typed errors so the retry loop handles them.
  if (typeof data.status === 'number' && data.message) {
    const status = data.status;
    const message = String(data.message);
    if (status === 401 || status === 403) {
      throw new AuthError(`Authentication failed: ${message}`, { status });
    }
    if (status === 429) {
      throw new RateLimitedError(`Rate limited: ${message}`, { status });
    }
    throw new BadResponseError(`API v3 error ${status}: ${message}`, {
      status,
      retryable: status >= 500
    });
  }

  return data;
};

// Low-level fetch with timeout + abort wiring. Returns the Response object
// so the caller can decide whether to consume it, retry, or refresh auth.
const fetchWithTimeout = async (
  url: string,
  init: RequestInit,
  effectiveSignal: AbortSignal | undefined
): Promise<Response> => {
  const timeoutController = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, DIRECT_REQUEST_TIMEOUT_MS);

  const onCallerAbort = () => timeoutController.abort();
  if (effectiveSignal) {
    if (effectiveSignal.aborted) timeoutController.abort();
    else effectiveSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    return await fetch(url, { ...init, signal: timeoutController.signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      if (effectiveSignal?.aborted) throw error;
      if (timedOut) {
        throw new TimeoutError(
          `Direct Nightscout request timed out after ${DIRECT_REQUEST_TIMEOUT_MS / 1000}s`,
          { status: 504, retryable: true }
        );
      }
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    if (effectiveSignal) effectiveSignal.removeEventListener('abort', onCallerAbort);
  }
};

// Single-attempt direct fetch. Throws typed NightscoutErrors for retry logic.
const performDirectFetch = async (
  validatedUrl: string,
  normalizedPath: string,
  trimmedToken: string | undefined,
  apiVersion: 'v1' | 'v3' | 'auto',
  requestMethod: 'GET' | 'POST' | 'PUT' | 'DELETE',
  requestBody: unknown,
  effectiveSignal?: AbortSignal
): Promise<unknown> => {
  const effectiveApiVersion: 'v1' | 'v3' =
    apiVersion === 'auto' ? detectApiVersionFromPath(normalizedPath) : apiVersion;

  const upperMethod = requestMethod.toUpperCase();
  const shouldSendBody = upperMethod !== 'GET' && upperMethod !== 'HEAD';

  // Build the target URL and headers according to the API version's auth
  // scheme. See the header comment on buildTargetUrl / getV3Jwt above.
  const buildAttempt = async (
    refreshJwt: boolean
  ): Promise<{ url: string; headers: Record<string, string> }> => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (shouldSendBody) headers['Content-Type'] = 'application/json';

    let url: string;
    if (trimmedToken && effectiveApiVersion === 'v3') {
      const jwt = await getV3Jwt(validatedUrl, trimmedToken, refreshJwt, effectiveSignal);
      headers['Authorization'] = `Bearer ${jwt}`;
      url = buildTargetUrl(validatedUrl, normalizedPath);
    } else if (trimmedToken) {
      // v1: pass as ?token= query param — server-side exchange, no preflight.
      url = buildTargetUrl(validatedUrl, normalizedPath, trimmedToken);
    } else {
      url = buildTargetUrl(validatedUrl, normalizedPath);
    }

    return { url, headers };
  };

  const init: RequestInit = {
    method: upperMethod,
    body: shouldSendBody ? JSON.stringify(requestBody ?? {}) : undefined,
    credentials: 'omit'
  };

  let attempt = await buildAttempt(false);
  let response = await fetchWithTimeout(attempt.url, { ...init, headers: attempt.headers }, effectiveSignal);

  // v3 JWTs are short-lived. If the server rejects ours, exchange a fresh
  // one and retry the request exactly once before falling through to the
  // outer retry/error handling.
  if (
    response.status === 401 &&
    trimmedToken &&
    effectiveApiVersion === 'v3'
  ) {
    debugWarn('🔄 v3 request returned 401 — refreshing JWT and retrying once');
    // If the JWT exchange itself fails, the thrown error propagates directly,
    // which is more actionable than the original 401 from the v3 endpoint.
    attempt = await buildAttempt(true);
    response = await fetchWithTimeout(attempt.url, { ...init, headers: attempt.headers }, effectiveSignal);
  }

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    const message = parseErrorResponse(errorText);
    const status = response.status;

    if (status === 401 || status === 403) {
      throw new AuthError(`Authentication failed: ${message}`, { status, cause: errorText });
    }
    if (status === 429) {
      throw new RateLimitedError(`Rate limited: ${message}`, { status, cause: errorText });
    }
    if (status === 504) {
      throw new TimeoutError(`Request timeout: ${message}`, { status, cause: errorText });
    }

    const retryable = status >= 500 || status === 502 || status === 503;
    throw new BadResponseError(`HTTP ${status}: ${message}`, { status, retryable, cause: errorText });
  }

  const responseText = await response.text();

  let parsed: unknown;
  try {
    parsed = responseText ? JSON.parse(responseText) : null;
  } catch (parseError) {
    const parseErrorMessage = parseError instanceof Error ? parseError.message : String(parseError);
    debugError('Failed to parse direct Nightscout response:', {
      error: parseErrorMessage,
      responsePreview: responseText.substring(0, 200)
    });
    throw new BadResponseError(
      `Failed to parse Nightscout response: ${parseErrorMessage}`,
      { retryable: true, cause: responseText.substring(0, 200) }
    );
  }

  const normalized = effectiveApiVersion === 'v3' ? unwrapV3Envelope(parsed) : parsed;

  if (normalized == null) {
    debugWarn('⚠️ No data received from Nightscout server (direct), returning empty array');
    return [];
  }

  if (typeof normalized !== 'object') {
    throw new BadResponseError(
      `Invalid response type from Nightscout: expected object or array, got ${typeof normalized}`,
      { retryable: false }
    );
  }

  debugLog(
    `✅ Received data from Nightscout (direct): ${Array.isArray(normalized) ? normalized.length + ' items' : 'object'}`
  );

  return normalized;
};

// Direct-mode counterpart to makeProxyRequest in ./nightscoutService.ts.
// Same signature, same return/throw contract — with its own retry+cache loop.
export const makeDirectRequest = async (
  nightscoutUrl: string,
  path: string,
  token?: string,
  signal?: AbortSignal,
  apiVersion: 'v1' | 'v3' | 'auto' = 'auto',
  authMethod: 'bearer' | 'api-secret' | 'url-param' | 'auto' = 'auto',
  requestMethod: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
  requestBody?: unknown
): Promise<unknown> => {
  if (signal?.aborted) {
    debugLog('Direct request aborted before starting:', signal.reason);
    return null;
  }

  try {
    const validatedUrl = formatUrl(nightscoutUrl);
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const trimmedToken = token?.trim();

    const isCacheable = requestMethod === 'GET' && (requestBody === undefined || requestBody === null);
    const cacheTtlMs = isCacheable ? getRequestCacheTtlMs(normalizedPath) : undefined;
    const cacheKey = isCacheable
      ? JSON.stringify({
          mode: 'direct',
          url: validatedUrl,
          path: normalizedPath,
          tokenHash: trimmedToken ? hashStringForCacheKey(trimmedToken) : '',
          apiVersion,
          authMethod,
          method: requestMethod
        })
      : null;

    const executeWithRetries = async (effectiveSignal?: AbortSignal): Promise<unknown> => {
      let lastError: Error | null = null;

      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        try {
          if (effectiveSignal?.aborted) {
            debugLog('Direct request aborted before attempt:', effectiveSignal.reason);
            return null;
          }

          if (attempt > 0) {
            const baseDelay = Math.min(
              INITIAL_RETRY_DELAY * Math.pow(2, attempt - 1),
              MAX_RETRY_DELAY
            );
            const jitteredDelay = Math.floor(baseDelay / 2 + Math.random() * (baseDelay / 2));
            await sleep(jitteredDelay, effectiveSignal);
          }

          debugLog(`📡 Making direct Nightscout request:`, {
            url: validatedUrl?.substring(0, 50) + '...',
            path: normalizedPath,
            hasToken: !!trimmedToken,
            apiVersion,
            requestMethod,
            attempt: attempt + 1
          });

          return await performDirectFetch(
            validatedUrl,
            normalizedPath,
            trimmedToken,
            apiVersion,
            requestMethod,
            requestBody,
            effectiveSignal
          );
        } catch (error) {
          if (effectiveSignal?.aborted) {
            debugLog('Direct request aborted during error handling:', effectiveSignal.reason);
            return null;
          }

          if (error instanceof Error && error.name === 'AbortError') {
            debugLog('Direct request aborted:', error.message);
            return null;
          }

          const errorMessage = error instanceof Error ? error.message : String(error);
          lastError = error instanceof Error ? error : new Error(errorMessage);

          if (isNightscoutError(error) && !error.retryable) {
            debugError('Non-retryable Nightscout error (direct), not retrying:', errorMessage);
            throw error;
          }

          if (error instanceof TypeError && errorMessage.includes('Failed to fetch')) {
            lastError = new Error(
              `Network connection failed (direct mode). This could be due to:\n` +
                '• Your Nightscout server is offline, unreachable, or has an invalid SSL certificate\n' +
                '• CORS is not enabled on your Nightscout server for this origin\n' +
                '• Browser ad blockers or firewalls blocking the request\n' +
                '• Your internet connection is unstable\n\n' +
                'When VITE_NIGHTSCOUT_DIRECT is enabled, the browser talks to Nightscout directly, ' +
                'so the server must allow cross-origin requests from this app.\n' +
                `Original error: ${errorMessage || 'No error message provided'}`
            );
          }

          debugWarn('Direct request error:', {
            attempt: attempt + 1,
            error: lastError.message,
            nightscoutError: isNightscoutError(error)
              ? { kind: error.kind, status: error.status, retryable: error.retryable }
              : null
          });

          if (attempt === MAX_RETRIES - 1) {
            if (isNightscoutError(error)) throw error;
            throw new Error(`Failed after ${MAX_RETRIES} attempts: ${lastError.message}`);
          }
        }
      }

      throw lastError || new Error('Failed to make direct request after all retries');
    };

    const waitUnlessAborted = async (promise: Promise<unknown>): Promise<unknown> => {
      if (!signal) return promise;
      if (signal.aborted) return null;

      return await Promise.race<unknown>([
        promise,
        new Promise<unknown>((resolve) => {
          signal.addEventListener('abort', () => resolve(null), { once: true });
        })
      ]);
    };

    if (cacheKey) {
      const shared = directRequestCache.getOrCreate(
        cacheKey,
        () => executeWithRetries(undefined),
        cacheTtlMs
      );
      return await waitUnlessAborted(shared);
    }

    return await executeWithRetries(signal);
  } catch (error) {
    if (isNightscoutError(error)) throw error;

    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to make direct Nightscout request: ${errorMessage}`);
  }
};
