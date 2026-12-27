/** For tests that stub the global fetch: paymail requests go through that stub too, instead of the real https client. */
import type { Transport } from '../src/publicFetch';

export const viaFetch: Transport = async (u, init) => {
  const r = await fetch(u.href, { method: init.method ?? 'GET', body: init.body });
  return { status: r.status, headers: Object.fromEntries(r.headers), text: await r.text() };
};
