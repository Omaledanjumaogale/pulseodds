// ── Cloudflare R2 blob store (the heavy-data plane) ──────────────────────────
//
// Convex is the free-tier control plane: accounts, access, quotas, pointers and
// small metadata. Everything bulky — the archived evidence report/odds JSON —
// lives in Cloudflare R2 and Convex keeps only a key + byte count.
//
// Convex actions cannot hold R2 credentials safely in client code and cannot
// use a Workers binding, so writes/reads go through a token-guarded Pages
// Function (`functions/blob/[[path]].js`) that owns the `BLOB` R2 binding:
//
//   Convex action --HTTPS + Bearer token--> /blob/<key> --binding--> R2
//
// Configuration (Convex deployment environment variables):
//   R2_PROXY_URL    e.g. https://pulseodds.ewinproject.org/blob
//   R2_PROXY_TOKEN  shared secret; must equal the Pages env R2_PROXY_TOKEN
//
// Fail-open by design: when either variable is missing the helpers report
// "not configured" and callers keep the payload in Convex. A missing secret can
// therefore never destroy an archive.

declare const process: { env: Record<string, string | undefined> };

const REQUEST_TIMEOUT_MS = 20_000;

export function blobConfigured(): boolean {
  return Boolean((process.env.R2_PROXY_URL || '').trim()) && Boolean((process.env.R2_PROXY_TOKEN || '').trim());
}

function proxyBase(): string {
  return (process.env.R2_PROXY_URL || '').trim().replace(/\/+$/, '');
}

function proxyToken(): string {
  return (process.env.R2_PROXY_TOKEN || '').trim();
}

/** Lowercase, URL-safe path segment. Deterministic (same input → same output). */
export function safeSegment(value: string): string {
  const cleaned = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || 'x';
}

/** Stable 32-bit FNV-1a hash, used to keep sanitised keys collision-free. */
export function hash32(value: string): string {
  let hash = 0x811c9dc5;
  const text = String(value ?? '');
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** R2 object key for one archived evidence row. */
export function evidenceKey(sportId: string, dayKey: string, matchId: string): string {
  return `evidence/${safeSegment(sportId)}/${safeSegment(dayKey)}/${safeSegment(matchId)}-${hash32(
    `${sportId}|${matchId}`
  )}.json`;
}

function encodeKey(key: string): string {
  return key
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function request(
  method: 'GET' | 'PUT' | 'DELETE',
  key: string,
  body?: string
): Promise<Response | null> {
  if (!blobConfigured()) return null;
  try {
    const response = await fetch(`${proxyBase()}/${encodeKey(key)}`, {
      method,
      headers: {
        Authorization: `Bearer ${proxyToken()}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    return response;
  } catch (error: any) {
    console.warn('[blobStore] request failed:', key, error?.message || error);
    return null;
  }
}

export type PutResult = { ok: boolean; bytes: number; error?: string };

/** JSON-encode and store one object. Never throws. */
export async function putJson(key: string, value: unknown): Promise<PutResult> {
  let body: string;
  try {
    body = JSON.stringify(value);
  } catch (error: any) {
    return { ok: false, bytes: 0, error: `serialise: ${String(error?.message || error).slice(0, 120)}` };
  }
  const bytes = body.length;
  const response = await request('PUT', key, body);
  if (!response) return { ok: false, bytes: 0, error: 'not configured' };
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    return { ok: false, bytes: 0, error: `http ${response.status}: ${detail.slice(0, 120)}` };
  }
  return { ok: true, bytes };
}

/** Read one JSON object back. Returns null when missing/unconfigured/invalid. */
export async function getJson(key: string): Promise<unknown | null> {
  const response = await request('GET', key);
  if (!response || !response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** Best-effort delete (used by tests/cleanup). Returns true when removed. */
export async function deleteObject(key: string): Promise<boolean> {
  const response = await request('DELETE', key);
  return Boolean(response?.ok);
}
