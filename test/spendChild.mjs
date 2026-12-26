/**
 * A child process that pays and may be killed on the way: node spendChild.mjs <compiled dir> <path> <mode> [usd]
 * Wallet, Store, network and phone are stubs that write what they were handed to $OUT, one line each: nothing is real.
 *   mode  kill   SIGKILL as soon as the payment has been handed over
 *         ok     run to the end
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [dir, path, mode, usdArg] = process.argv.slice(2);
const load = (f) => import(pathToFileURL(join(dir, f)).href);
const usd = Number(usdArg ?? 1);
const TXID = 'ab'.repeat(32);
const handedOver = (what) => {
  appendFileSync(process.env.OUT, `${what}\n`);
  if (mode === 'kill') process.kill(process.pid, 'SIGKILL');
};
const { P2PKH, PrivateKey, ProtoWallet, Transaction } = await import('@bsv/sdk');
const lock = new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex();
const wallet = {
  createAction: async (a) => {
    await new Promise((r) => setTimeout(r, 20));
    if (a.options?.noSend) return { txid: TXID, tx: [1, 2, 3] };
    handedOver(`wallet ${path}`);
    return { txid: TXID, sendWithResults: [{ txid: TXID, status: 'unproven' }] };
  },
  abortAction: async () => ({ aborted: true }),
};

if (path === 'withdraw') {
  const { withdrawFrom } = await load('brc100Actions.js');
  const to = PrivateKey.fromRandom().toAddress();
  wallet.createAction = ((real) => async (a) => (a.options?.noSend ? { txid: process.env.TXID ?? TXID } : real(a)))(wallet.createAction);
  await withdrawFrom('t', { wallet, sendWaiting: async () => undefined }, { amount: usd, address: to, have: 1e9, rate: 50 }).then(
    () => appendFileSync(process.env.OUT, 'paid\n'),
    (e) => appendFileSync(process.env.OUT, `error ${e.message}\n`),
  );
} else if (path === 'store') {
  const { buy, setStoreDeps } = await load('storeBuy.js');
  const id = new ProtoWallet(PrivateKey.fromRandom());
  Object.assign(wallet, { getPublicKey: (a) => id.getPublicKey(a), createSignature: (a) => id.createSignature(a) });
  const sats = Math.round((usd / 50) * 1e8);
  const quote = { product: 'theme', quote_id: 'a'.repeat(32), usd, sats, outputs: [{ script: lock, satoshis: sats }], memo_hex: '006a01aa', expires_at: new Date(Date.now() + 3e5).toISOString() };
  setStoreDeps({ api: () => 'https://store.test', rate: async () => 50, open: async () => ({ name: 't', wallet, close: async () => undefined }), sleep: async () => undefined, fetch: async (u) => new Response(JSON.stringify(String(u).endsWith('quote') ? quote : {}), { status: 200 }) });
  await buy({ product: 'theme', maxUsd: usd });
} else if (path === 'send' || path === 'buy-listing') {
  const parent = new Transaction();
  globalThis.fetch = async (u, init) => {
    const url = String(u?.url ?? u);
    if ((init?.method ?? 'GET') === 'POST') return handedOver('network'), new Response('ok', { status: 500 });
    if (url.endsWith('/exchangerate')) return Response.json({ rate: 50 });
    if (url.endsWith('/unspent')) return Response.json([{ tx_hash: parent.id('hex'), tx_pos: 0, value: 50_000_000, height: 1 }]);
    if (url.endsWith('/hex')) return new Response(parent.toHex());
    return new Response('no', { status: 404 });
  };
  if (path === 'send') {
    const { send } = await load('actions.js');
    parent.addOutput({ lockingScript: new P2PKH().lock((await load('store.js')).resolveAccount('t').payAddress), satoshis: 50_000_000 });
    await send(usd, PrivateKey.fromRandom().toAddress(), 't', { passphrase: 'test-passphrase-1' });
  } else {
    const { OrdLockV2 } = await import('@1sat/templates');
    const { buyListing, setSellDeps } = await load('sell.js');
    const listing = new Transaction();
    listing.addOutput({ lockingScript: OrdLockV2.lock(PrivateKey.fromRandom().toAddress(), PrivateKey.fromRandom().toAddress(), Math.round((usd / 50) * 1e8)), satoshis: 1 });
    setSellDeps({ open: async () => ({ name: 't', ctx: { wallet }, sendWaiting: async () => undefined, close: async () => undefined }), fetchTx: async () => listing, unspent: async () => true, rate: async () => 50, overlayFee: async () => null, actions: { buyOrdinal: { execute: (ctx) => ctx.wallet.createAction({ description: 'buy it' }) } } });
    await buyListing({ outpoint: `${listing.id('hex')}_0` });
  }
} else if (path === 'phone-send' || path === 'mint') {
  const { PhoneSession } = await load('paired.js');
  PhoneSession.open = async () => ({
    close: () => undefined,
    call: async (action) => {
      if (action === 'info') return { scopes: ['mint'], mint: { itemsLeft: 9, usdLeft: 9 } };
      if (action === 'mint_quote') return { satsPerKb: 1_000_000, bsvUsd: 50 };
      handedOver(`phone ${action}`);
      return { text: 'Sent', txid: TXID, outpoint: `${TXID}_0`, sats: 1, usd, mint: { itemsLeft: 8, usdLeft: 8 } };
    },
  });
  if (path === 'mint') await (await load('mint.js')).runMint([{ file: process.env.FILE, title: 'a' }], { account: 't', collection: { kind: 'none' }, out: () => {} });
  else await (await load('actions.js')).send(usd, '1X', 't');
} else if (path === 'serve' || path === 'serve-paired') {
  const { serve } = await load('brc100.js');
  const { issueToken } = await load('servePairing.js');
  const paired = path === 'serve-paired';
  const fund = new Transaction();
  fund.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 100_000_000 });
  const call = async (m, a) => {
    if (!paired && a.options?.noSend) {
      const t = new Transaction();
      t.addInput({ sourceTransaction: fund, sourceOutputIndex: 0, unlockingScript: new P2PKH().lock('1BitcoinEaterAddressDontSendf59kuE'), sequence: 1 });
      t.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 100_000_000 - 50 });
      return { txid: t.id('hex'), tx: t.toAtomicBEEF(true) };
    }
    handedOver(`${path} ${m}`);
    return { txid: TXID, sendWithResults: [] };
  };
  const server = await serve({ paired, call, close: async () => undefined }, { account: 't', origins: ['shop.example'], port: 0, arc: async () => undefined, usdPerBsv: async () => 50, maxUsdPerAction: 100, sessionBudgetUsd: 100 });
  await fetch(`http://127.0.0.1:${server.address().port}/createAction`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example', Authorization: `Bearer ${issueToken('shop.example')}` },
    body: JSON.stringify({ description: 'pay the shop', outputs: [{ lockingScript: lock, satoshis: Math.round((usd / 50) * 1e8), outputDescription: 'the price' }] }),
  });
  server.close();
}
process.exit(0);
