import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

export default {
  preprocess: vitePreprocess(),
  kit: {
    adapter: adapter({
      pages: 'dist',
      assets: 'dist',
      fallback: '200.html',
      strict: false
    }),

    // Hash-mode CSP: SvelteKit emits a `<meta http-equiv="content-security-policy">`
    // in every prerendered page, with a sha256 hash for each inline script it
    // generates. That removes the need for `script-src 'unsafe-inline'`, which a
    // static Cloudflare `_headers` policy cannot avoid (the inline bootstrap
    // differs per build, and _headers is a static file with no build step).
    // `frame-ancestors` is not allowed in a meta-tag policy; framing is blocked by
    // the `X-Frame-Options: DENY` header in static/_headers instead.
    csp: {
      mode: 'hash',
      directives: {
        'default-src': ['self'],
        'script-src': ['self', 'https://checkout.flutterwave.com', 'https://static.cloudflareinsights.com'],
        // Inline style attributes and <style> blocks are still allowed; style
        // injection is a far lower risk than script injection, and hashing every
        // generated style block would break Svelte's client-side style handling.
        'style-src': ['self', 'unsafe-inline'],
        'img-src': ['self', 'data:', 'https:'],
        'font-src': ['self', 'data:'],
        'connect-src': [
          'self',
          'https://*.convex.cloud',
          'wss://*.convex.cloud',
          'https://*.convex.site',
          'https://api.flutterwave.com',
          'https://checkout.flutterwave.com',
          'https://cloudflareinsights.com'
        ],
        'frame-src': ['https://checkout.flutterwave.com', 'https://*.flutterwave.com'],
        'worker-src': ['self', 'blob:'],
        'object-src': ['none'],
        'base-uri': ['self'],
        'form-action': ['self', 'https://*.flutterwave.com']
      }
    }
  }
};
