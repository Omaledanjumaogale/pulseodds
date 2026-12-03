// Cloudflare Pages Function — the ONLY holder of the R2 binding.
//
// Convex actions write bulky archives here (evidence reports + odds snapshots)
// and read them back; the Convex database keeps just the key and byte count.
// Access is token-guarded: /blob/* is never public, and the key prefix is
// allow-listed so a leaked token cannot scribble over unrelated objects.
//
// Routes (Pages maps the catch-all to this file):
//   PUT    /blob/evidence/<sport>/<day>/<id>.json
//   GET    /blob/evidence/<sport>/<day>/<id>.json
//   HEAD   /blob/evidence/<sport>/<day>/<id>.json
//   DELETE /blob/evidence/<sport>/<day>/<id>.json
//
// Required Pages env:
//   BLOB            R2 bucket binding (wrangler.toml: bucket_name = "pulseodds-blobs")
//   R2_PROXY_TOKEN  shared secret, identical to the Convex deployment variable

const ALLOWED_PREFIXES = ['evidence/', 'verdicts/', 'ewin/'];
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** @param {number} status @param {Record<string, unknown>} payload */
function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

/** Length-safe, constant-time string comparison. */
function secretsMatch(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** @param {any} params */
function objectKey(params) {
  const raw = Array.isArray(params?.path) ? params.path.join('/') : String(params?.path ?? '');
  const key = raw.replace(/^\/+/, '').replace(/\/+/g, '/');
  if (!key || key.length > 300) return null;
  if (key.includes('..') || key.includes('//')) return null;
  if (!/^[A-Za-z0-9._/-]+$/.test(key)) return null;
  if (!ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix))) return null;
  return key;
}

/** @param {{ request: Request, env: any, params: any }} context */
export async function onRequest({ request, env, params }) {
  const bucket = env && env.BLOB;
  if (!bucket) {
    return json(503, {
      ok: false,
      error: 'R2 binding BLOB is not configured on this Pages project.'
    });
  }
  const token = env && env.R2_PROXY_TOKEN;
  if (!token) {
    return json(503, { ok: false, error: 'R2_PROXY_TOKEN secret is not configured.' });
  }
  const authorization = request.headers.get('Authorization') || '';
  if (!secretsMatch(authorization, `Bearer ${token}`)) {
    return json(401, { ok: false, error: 'Unauthorized' });
  }

  const key = objectKey(params);
  if (!key) return json(400, { ok: false, error: 'Invalid object key.' });

  try {
    if (request.method === 'GET' || request.method === 'HEAD') {
      const head = await bucket.head(key);
      if (!head) return json(404, { ok: false, error: 'Not found' });
      if (request.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Type': head.httpMetadata?.contentType || 'application/json',
            'Content-Length': String(head.size),
            'Cache-Control': 'no-store'
          }
        });
      }
      const object = await bucket.get(key);
      if (!object) return json(404, { ok: false, error: 'Not found' });
      return new Response(object.body, {
        status: 200,
        headers: {
          'Content-Type': object.httpMetadata?.contentType || 'application/json',
          'Content-Length': String(object.size),
          'Cache-Control': 'no-store',
          ETag: object.httpEtag
        }
      });
    }

    if (request.method === 'PUT') {
      const declared = Number(request.headers.get('Content-Length') || 0);
      if (declared > MAX_BODY_BYTES) return json(413, { ok: false, error: 'Payload too large' });
      const body = await request.text();
      const bytes = new TextEncoder().encode(body).length;
      if (bytes > MAX_BODY_BYTES) return json(413, { ok: false, error: 'Payload too large' });
      await bucket.put(key, body, {
        httpMetadata: {
          contentType: request.headers.get('Content-Type') || 'application/json',
          cacheControl: 'no-store'
        }
      });
      return json(200, { ok: true, key, bytes });
    }

    if (request.method === 'DELETE') {
      await bucket.delete(key);
      return json(200, { ok: true, key });
    }

    return json(405, { ok: false, error: 'Method not allowed' });
  } catch (error) {
    return json(500, { ok: false, error: String((error && error.message) || error).slice(0, 200) });
  }
}
