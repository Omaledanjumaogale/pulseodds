import { initConvex } from 'convex-svelte/sveltekit';

const url =
  (import.meta as any)?.env?.PUBLIC_CONVEX_URL ||
  'https://gallant-minnow-735.eu-west-1.convex.cloud';

initConvex(url);
