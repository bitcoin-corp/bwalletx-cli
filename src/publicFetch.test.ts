/** Paymail hosts choose the addresses we call next: only public https hosts are contacted. No network: DNS is a stub. */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk';
import { checkPublicUrl, isPublicAddress, publicJson, setPublicTransport, type Transport } from './publicFetch';
import { notifyP2p, resolveDestination } from './wallet';

afterEach(() => setPublicTransport(null));

const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => ({ status, headers, text: JSON.stringify(v) });

test('private, local and special addresses are not public', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '::1', '::', 'fe80::1', 'fd00::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.168.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'nonsense', ''])
    expect(isPublicAddress(a), a).toBe(false);
  for (const a of ['8.8.8.8', '172.32.0.1', '104.21.5.6', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808']) expect(isPublicAddress(a), a).toBe(true);
});

test('only https to a public host name', () => {
  for (const u of ['http://pay.example.test/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://2130706433/x', 'https://0x7f.1/x', 'https://localhost/x', 'https://a.localhost/x', 'https://printer.local/x', 'https://router/x', 'https://u:p@pay.example.test/x', 'file:///x', 'nonsense'])
    expect(() => checkPublicUrl(u), u).toThrow();
  expect(checkPublicUrl('https://pay.example.test/x').host).toBe('pay.example.test');
});

describe('paymail lookups', () => {
  /** A paymail host whose capabilities point where `url` says. */
  const host = (url: string) => {
    const seen: string[] = [];
    const t: Transport = async (u) => {
      seen.push(u.href);
      if (u.pathname === '/.well-known/bsvalias') return json({ capabilities: { '2a40af698840': url, '5f1323cddf31': url } });
      return json({ outputs: [{ script: new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex(), satoshis: 1000 }], reference: 'r' });
    };
    setPublicTransport(t);
    return seen;
  };

  test.each(['http://pay.example.test/p', 'https://127.0.0.1:8080/p', 'https://192.168.1.1/p', 'https://localhost/p', 'https://[::1]/p'])('a capability at %s is never called', async (url) => {
    const seen = host(url);
    await expect(resolveDestination('bob@pay.example.test', 1000, 'me')).rejects.toThrow(/Refused/);
    expect(seen).toEqual(['https://pay.example.test/.well-known/bsvalias']);
  });

  test.each(['bob@localhost', 'bob@127.0.0.1', 'bob@192.168.0.1:8443', 'bob@pay.example.test/x?', 'bob@a@b.test', 'bob@router'])('%s is not looked up at all', async (to) => {
    const seen = host('https://pay.example.test/p');
    await expect(resolveDestination(to, 1000, 'me')).rejects.toThrow(/Refused|Bad paymail/);
    expect(seen).toEqual([]);
  });

  test('a public host works as before, and the hand-over is checked too', async () => {
    const seen = host('https://api.example.test/{alias}@{domain.tld}');
    const d = await resolveDestination('bob@pay.example.test', 1000, 'me');
    expect(d.p2p?.url).toBe('https://api.example.test/bob@pay.example.test');
    const before = seen.length;
    const tx = new Transaction();
    tx.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 1 });
    await expect(notifyP2p({ url: 'https://10.0.0.1/r', reference: 'r' }, tx, 'me')).rejects.toThrow(/Refused/);
    expect(seen.length).toBe(before);
  });

  test('a redirect is checked like the first address, only for reads, and only a few', async () => {
    const seen: string[] = [];
    const go = (to: string, method = 'GET') => {
      seen.length = 0;
      setPublicTransport(async (u) => (seen.push(u.href), u.pathname === '/a' ? json({}, 302, { location: to }) : json({ ok: 1 })));
      return publicJson('https://pay.example.test/a', method === 'GET' ? {} : { method, body: '{}' });
    };
    expect(await go('https://www.example.test/b')).toEqual({ ok: 1 });
    await expect(go('https://127.0.0.1/b')).rejects.toThrow(/Refused/);
    await expect(go('http://www.example.test/b')).rejects.toThrow(/https/);
    expect(seen).toEqual(['https://pay.example.test/a']);
    await expect(go('/a')).rejects.toThrow(/redirect/);
    await expect(go('https://www.example.test/b', 'POST')).rejects.toThrow(/redirect/);
  });
});

test('the address connected to is the one checked: a name that resolves to this machine is refused', async () => {
  // A throwaway server on this machine and the real transport; the name resolves here through a stubbed DNS answer.
  const hits = vi.fn();
  const server = createServer((_q, r) => void r.end('{}'));
  server.on('connection', hits);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const dns = (await import('node:dns')).default;
  const answer = (_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
  const spy = vi.spyOn(dns, 'lookup').mockImplementation(answer as never);
  try {
    await expect(publicJson(`https://pay.example.test:${port}/x`)).rejects.toThrow(/not a public address/);
    expect(spy).toHaveBeenCalled();
    expect(hits).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    await new Promise((r) => server.close(r));
  }
});
