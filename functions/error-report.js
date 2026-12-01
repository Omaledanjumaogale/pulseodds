// functions/error-report.js
// Same-origin relay for the client error beacon (see src/app.html).
//
// The browser used to POST straight to the Convex site origin, which sends no
// CORS headers — so every beacon was blocked before it left the tab. This
// function accepts the same-origin POST and forwards the tightly truncated
// payload to the Convex HTTP route (/api/error-report), which owns the
// ring-buffer errorLog table.
const DEFAULT_CONVEX_SITE_URL = 'https://gallant-minnow-735.eu-west-1.convex.site';

/** @param {{ request: Request, env: { CONVEX_SITE_URL?: string } }} context */
export async function onRequestPost({ request, env }) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) {
    return new Response(JSON.stringify({ ok: false }), { status: 403, headers });
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ ok: false }), { status: 400, headers });
  }

  const site = String((env && env.CONVEX_SITE_URL) || DEFAULT_CONVEX_SITE_URL).replace(/\/$/, '');
  try {
    await fetch(`${site}/api/error-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: String(body.source || 'client').slice(0, 60),
        message: String(body.message || 'unknown').slice(0, 500),
        href: String(body.href || '').slice(0, 200)
      }),
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    /* error reporting is best-effort — never surface a failure to the client */
  }
  return new Response(JSON.stringify({ ok: true }), { headers });
}

export async function onRequest() {
  return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
    status: 405,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}
