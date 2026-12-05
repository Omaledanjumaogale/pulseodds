import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url }) => {
  const hub = (import.meta as any)?.env?.PUBLIC_EWIN_HUB_APP_URL || 'https://ewinproject.org';
  const callback = `${url.origin}/auth/ewin/callback`;
  const target = `${hub}/auth/sso?client_id=pulseodds&redirect_uri=${encodeURIComponent(callback)}`;
  throw redirect(302, target);
};
