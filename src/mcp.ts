/**
 * `bwalletx mcp`: stdio MCP server exposing the same operations, through the same gate.
 *
 * Human-only (never exposed here, by design): raising/clearing caps, rate limits or approve-above, `resume`,
 * `strategy load --live`, `key import`, `pair` / `login` / `logout`, `brc100 migrate`, and starting/stopping
 * `serve`. Since 0.6.0 being off MCP is not the only guard: the CLI commands themselves need the owner PIN at an
 * interactive terminal (ownerGate.ts), and this process marks itself so any of them run from here are refused.
 * An agent may tighten things (`stop_all`, `lower_cap`) but never loosen them.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as act from './actions.js';
import * as b1 from './brc100Actions.js';
import * as mint from './mint.js';
import * as sell from './sell.js';
import * as storeBuy from './storeBuy.js';
import { allStopped, getLoaded, mcpMaxUsdPerCall, resolveAccount } from './store.js';
import { lowerCap, markUnderMcp, stopAllAgents } from './ownerGate.js';
import { isDirectoryOnly, notOffered } from './directoryOnly.js';
import * as rec from './record/actions.js';

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 2) }] });
const wrap =
  <A>(fn: (a: A) => Promise<unknown> | unknown) =>
  async (a: A) => {
    try {
      return json(await fn(a));
    } catch (e) {
      return { ...json({ error: e instanceof Error ? e.message : String(e) }), isError: true };
    }
  };

export type McpOptions = { mintDir?: string };

export async function runMcp(version: string, o: McpOptions = {}) {
  const server = createMcpServer(version, o);
  await server.connect(new StdioServerTransport());
}

/** The MCP server with every tool registered (no transport), so tests can drive it in memory. */
export function createMcpServer(version: string, opts: McpOptions = {}) {
  markUnderMcp();
  const mintDir = mint.prepareMintDir(opts.mintDir);
  const mintDryRuns = new Map<string, number>();
  const overLimit = (usd: number, what: string) => {
    const max = mcpMaxUsdPerCall();
    return usd > max + 1e-9 ? { ok: false, text: `Refused: $${usd} is over the $${max} per-call limit for MCP ${what} (BWALLETX_MCP_MAX_USD)` } : null;
  };
  const server = new McpServer({ name: 'bwalletx', version });
  const account = z.string().optional().describe('Account name (default: the default account)');
  // Directory-only tokens (directoryOnly.ts, $SCAMMERS: Holder Terms 8.3) are never priced, bought, listed or swapped.
  const NOT_OFFERED_NOTE = ' Directory-only tokens ($SCAMMERS) are refused with code NOT_OFFERED.';

  server.registerTool('accounts', { description: 'List bWalletX agent accounts imported into this CLI, with loaded strategies.' }, wrap(() => act.listAccounts()));
  server.registerTool(
    'balance',
    { description: 'BSV and BSV-21 token balances of an agent account, in USD.', inputSchema: { account } },
    wrap(({ account: a }: { account?: string }) => act.balance(a)),
  );
  server.registerTool(
    'price',
    { description: 'Floor price of a BSV-21 token (USD and sats per token) from live listings.' + NOT_OFFERED_NOTE, inputSchema: { tokenId: z.string().describe('BSV-21 id, txid_vout') } },
    wrap(({ tokenId }: { tokenId: string }) => (isDirectoryOnly(tokenId) ? notOffered() : act.price(tokenId))),
  );
  server.registerTool(
    'send',
    {
      description:
        'Send BSV worth `usd` dollars to an address or paymail. Gated: per-call limit (BWALLETX_MCP_MAX_USD, default $5), kill switch, daily cap, rate limit, strategy rules (token "BSV" and sendTo must allow it). Paper mode never signs. Live needs BWALLETX_PASSPHRASE in the server env (key-file accounts) or a paired phone with bWalletX open.',
      inputSchema: { usd: z.number().positive(), to: z.string(), account },
    },
    wrap(({ usd, to, account: a }: { usd: number; to: string; account?: string }) => overLimit(usd, 'sends') ?? act.send(usd, to, a)),
  );
  server.registerTool(
    'buy',
    {
      description:
        'Buy a BSV-21 token for at most maxUsd: the cheapest whole buyable 1Sat listing that fits, plus the 1% bWalletX market fee. Gated like send, including the per-call limit (BWALLETX_MCP_MAX_USD, default $5). Paper mode fills on the paper book; live signs and broadcasts (key-file accounts need BWALLETX_PASSPHRASE; paired accounts are signed on the phone).' +
        NOT_OFFERED_NOTE,
      inputSchema: { tokenId: z.string(), maxUsd: z.number().positive(), account },
    },
    wrap(async ({ tokenId, maxUsd, account: a }: { tokenId: string; maxUsd: number; account?: string }) => {
      if (isDirectoryOnly(tokenId)) return notOffered();
      const refused = overLimit(maxUsd, 'buys');
      if (refused) return refused;
      const name = resolveAccount(a).name;
      const paired = resolveAccount(a).kind === 'paired'; // the phone signs: no passphrase here
      if (!paired && getLoaded(name)?.mode !== 'paper' && !process.env.BWALLETX_PASSPHRASE) return { ok: false, text: 'Live buy needs BWALLETX_PASSPHRASE in the MCP server env' };
      return act.buy(tokenId, maxUsd, name);
    }),
  );
  const outpoint = z.string().describe('Outpoint, <txid>_<vout>');
  const dryRun = z.boolean().optional().describe('Build the transaction with the wallet but sign and broadcast nothing');
  const needPass = (_dry?: boolean) => (!process.env.BWALLETX_PASSPHRASE ? { ok: false, text: 'Needs BWALLETX_PASSPHRASE in the MCP server env (key-file accounts only)' } : null);
  server.registerTool(
    'list_for_sale',
    {
      description:
        "List an ordinal, OpNS name or BSV-21 token output from a key-file account's BRC-100 wallet on the 1Sat order book (OrdLock v2), like `bwalletx list`. Needs a loaded strategy that allows \"list\" and sets sellAboveUsd (the lowest price, checked against priceSats); otherwise refused, and the owner lists from their own terminal. Also gated by the kill switch and rate limit; paper mode refuses. dryRun builds only. Needs BWALLETX_PASSPHRASE (it opens the wallet, even for dryRun). Paired accounts are refused." +
        NOT_OFFERED_NOTE,
      inputSchema: { outpoint, priceSats: z.number().int().positive(), amount: z.string().optional().describe('BSV-21 only: tokens to list from the output (default all)'), account, dryRun },
    },
    wrap(async (o: { outpoint: string; priceSats: number; amount?: string; account?: string; dryRun?: boolean }) => needPass(o.dryRun) ?? sell.listForSale({ ...o, agent: true })),
  );
  server.registerTool(
    'unlist',
    { description: 'Cancel one of the account\'s 1Sat listings (the item returns to its wallet), like `bwalletx unlist`. Gated like list_for_sale; dryRun builds only.', inputSchema: { outpoint, account, dryRun } },
    wrap(async (o: { outpoint: string; account?: string; dryRun?: boolean }) => needPass(o.dryRun) ?? sell.unlist(o)),
  );
  server.registerTool(
    'listings',
    { description: "The account's open 1Sat listings with price and live status (read-only; opens the wallet, so needs BWALLETX_PASSPHRASE).", inputSchema: { account } },
    wrap(async ({ account: a }: { account?: string }) => needPass() ?? sell.myListings(a)),
  );
  server.registerTool(
    'buy_listing',
    {
      description:
        'Buy one 1Sat listing (ordinal or BSV-21) by its outpoint with the account\'s BRC-100 wallet, like `bwalletx buy-listing`: seller price + 1% bWalletX market fee (+ overlay fee for tokens). Gated like buy; maxUsd (default and at most the per-call limit, BWALLETX_MCP_MAX_USD, $5) refuses anything dearer. dryRun builds only.' +
        NOT_OFFERED_NOTE,
      inputSchema: { outpoint, maxUsd: z.number().positive().optional(), account, dryRun },
    },
    wrap(async (o: { outpoint: string; maxUsd?: number; account?: string; dryRun?: boolean }) => {
      const max = mcpMaxUsdPerCall();
      const refused = o.maxUsd !== undefined ? overLimit(o.maxUsd, 'buys') : null;
      if (refused) return refused;
      return needPass(o.dryRun) ?? sell.buyListing({ ...o, maxUsd: o.maxUsd ?? max });
    }),
  );
  server.registerTool(
    'strategy_show',
    { description: 'Show the strategy loaded into an account (rules, mode, paper book).', inputSchema: { account } },
    wrap(({ account: a }: { account?: string }) => act.strategyShow(a)),
  );
  server.registerTool(
    'strategy_load',
    {
      description: 'Load a bwalletx.strategy/1 file (path on this machine) into an account. Always loads in PAPER mode from MCP, and is refused while a live strategy is in force (replacing or unloading one takes the owner PIN, in a terminal); switching to live is a human step (`bwalletx strategy load --live`).',
      inputSchema: { file: z.string(), account },
    },
    wrap(({ file, account: a }: { file: string; account?: string }) => act.strategyLoad(file, a, false)),
  );
  server.registerTool(
    'log',
    { description: 'Recent activity log entries for an account (newest last).', inputSchema: { account, limit: z.number().int().positive().max(500).optional() } },
    wrap(({ account: a, limit }: { account?: string; limit?: number }) => act.log(a, limit ?? 50)),
  );
  server.registerTool(
    'stop_all',
    { description: 'Kill switch: stop every agent account. Every spending action is refused until the owner runs `bwalletx resume` (with the owner PIN, in a terminal).' },
    wrap(() => {
      stopAllAgents('MCP');
      return { stopped: true };
    }),
  );
  server.registerTool(
    'lower_cap',
    {
      description: "Lower an account's daily cap (USD per UTC day). Lowering only: raising or clearing a cap is an owner step (`bwalletx cap`, owner PIN, in a terminal).",
      inputSchema: { usdPerDay: z.number().positive(), account },
    },
    wrap(({ usdPerDay, account: a }: { usdPerDay: number; account?: string }) => ({ ok: true, text: lowerCap(resolveAccount(a).name, usdPerDay) })),
  );

  const wallet = z.enum(['local', 'shared']).optional().describe("local (default): the CLI's own BRC-100 wallet; shared: the account's 1Sat Storage wallet (only if the app uses it as active storage)");
  const isShared = (w?: string) => w === 'shared';
  server.registerTool(
    'brc100_balance',
    { description: "Spendable BSV in a key-file account's BRC-100 wallet (read-only). Needs BWALLETX_PASSPHRASE to open the wallet; paired accounts are refused (keys on the phone).", inputSchema: { account, wallet } },
    wrap(({ account: a, wallet: w }: { account?: string; wallet?: 'local' | 'shared' }) => b1.brc100Balance(a, isShared(w))),
  );
  server.registerTool(
    'brc100_addresses',
    { description: "Addresses a key-file account takes BSV in at: its pay address and the bWalletX app's receive addresses (read-only). Refused for paired accounts.", inputSchema: { account } },
    wrap(({ account: a }: { account?: string }) => b1.brc100Addresses(a)),
  );
  server.registerTool(
    'brc100_fund',
    {
      description:
        "Move the account's own plain BSV (pay address + app receive addresses) into its own BRC-100 wallet. No money leaves the account; logged as brc100-fund. Refused while all agents are stopped. Needs BWALLETX_PASSPHRASE.",
      inputSchema: { account, wallet },
    },
    wrap(async ({ account: a, wallet: w }: { account?: string; wallet?: 'local' | 'shared' }) => {
      if (allStopped()) return { ok: false, text: 'Refused: all agents are stopped (bwalletx resume)' };
      const r = await b1.brc100Fund(a, isShared(w));
      return { account: r.name, ...r.result };
    }),
  );
  server.registerTool(
    'brc100_withdraw',
    {
      description:
        'Send BSV worth `usd` dollars ("all" for everything, which also needs confirmAll: true) from the BRC-100 wallet to an address. Gated like send: per-call limit (BWALLETX_MCP_MAX_USD, default $5, applies to "all" too), kill switch, daily cap, rate limit, strategy rules; paper mode refuses (nothing signed). Logged; relayed to ARC. Needs BWALLETX_PASSPHRASE.',
      inputSchema: {
        usd: z.union([z.number().positive(), z.literal('all')]),
        address: z.string(),
        confirmAll: z.boolean().optional().describe('Must be true when usd is "all"'),
        account,
        wallet,
      },
    },
    wrap(({ usd, address, confirmAll, account: a, wallet: w }: { usd: number | 'all'; address: string; confirmAll?: boolean; account?: string; wallet?: 'local' | 'shared' }) => {
      if (usd === 'all' && confirmAll !== true) return { ok: false, text: 'Refused: withdrawing everything needs confirmAll: true' };
      const max = mcpMaxUsdPerCall();
      if (usd !== 'all' && usd > max + 1e-9) return { ok: false, text: `Refused: $${usd} is over the $${max} per-call limit for MCP withdrawals (BWALLETX_MCP_MAX_USD)` };
      return b1.brc100Withdraw(usd, address, a, isShared(w), max);
    }),
  );
  const mintOpts = {
    account: z.string().optional().describe('Paired account (pairing scope "Mint NFTs")'),
    collection: z.string().optional().describe('Create this collection with the first item and add the rest to it'),
    collectionId: z.string().optional().describe('Add to an existing collection of yours (<txid>_<vout>)'),
    description: z.string().optional().describe('Description for every item'),
    dryRun: z.boolean().optional().describe('Sizes and cost estimate only; nothing is sent'),
    confirm: z.boolean().optional().describe(`Needed for more than ${mint.MCP_MINT_CONFIRM_BYTES / 1048576} MB unless the same files had a dryRun in the last 15 minutes`),
  };
  type MintArgs = { account?: string; collection?: string; collectionId?: string; description?: string; dryRun?: boolean; confirm?: boolean };
  const mintGate = (o: MintArgs) => (!o.dryRun && allStopped() ? 'Refused: all agents are stopped (bwalletx resume)' : null);
  server.registerTool(
    'mint',
    {
      description:
        `Mint files as NFTs (public, on chain) on a paired phone, like \`bwalletx mint\`. Only files inside the mint folder (${mintDir}) can be minted: paths are relative to it; anything outside it after following links, dotfiles and hidden folders are refused. Over ${mint.MCP_MINT_CONFIRM_BYTES / 1048576} MB needs a dryRun first or confirm: true. The phone signs within the mint limits chosen when pairing (items and USD); refused while all agents are stopped. Key-file accounts cannot mint.`,
      inputSchema: { files: z.array(z.string()).min(1), title: z.string().optional().describe('Title (one file only)'), titleFromFilename: z.boolean().optional(), ...mintOpts },
    },
    wrap(async (o: MintArgs & { files: string[]; title?: string; titleFromFilename?: boolean }) => {
      const refused = mintGate(o);
      if (refused) return { ok: false, text: refused };
      const items = mint.confineItems(mint.itemsFor(o.files, o), mintDir);
      const big = mint.mintSizeGate(items, o, mintDryRuns);
      if (big) return { ok: false, text: big };
      return mint.runMint(items, { account: o.account, collection: mint.collectionOf(o), description: o.description, dryRun: o.dryRun, out: () => {} });
    }),
  );
  server.registerTool(
    'mint_manifest',
    {
      description: `Mint every entry of a manifest file ([{ title, file, sha256? }]) in order on a paired phone, like \`bwalletx mint-manifest\`; resumable via <manifest>.progress.json. The manifest and every file in it must be inside the mint folder (${mintDir}). Same limits as mint.`,
      inputSchema: { manifest: z.string(), ...mintOpts },
    },
    wrap(async (o: MintArgs & { manifest: string }) => {
      const refused = mintGate(o);
      if (refused) return { ok: false, text: refused };
      const manifest = mint.resolveMintFile(o.manifest, mintDir);
      const items = mint.confineItems(mint.readManifest(manifest), mintDir);
      const big = mint.mintSizeGate(items, o, mintDryRuns);
      if (big) return { ok: false, text: big };
      const progressPath = mint.progressPathFor(manifest);
      const r = await mint.runMint(items, { account: o.account, collection: mint.collectionOf(o), description: o.description, dryRun: o.dryRun, progressPath, out: () => {} });
      return o.dryRun ? r : { ...r, progressPath };
    }),
  );
  const product = z.enum(['theme', 'edition', 'branded']).describe('theme ($1), edition ($99/year) or branded (deposit; Setup $999, then Starter $99/month)');
  const productFields = z.record(z.string(), z.unknown()).optional().describe('The product\'s own fields from list_products (quote_fields), e.g. { pack: "vexvoid" }');
  server.registerTool(
    'list_products',
    { description: 'bWalletX Store products agents can buy: $1 themes (VexVoid, NPG, NPGX, emoji…), the Theme edition ($99/year) and the Branded edition (Setup $999, then Starter $99/month or $990/year: buying pays the deposit, which counts towards the price, with a brief). Read-only.' },
    wrap(() => storeBuy.listProducts()),
  );
  server.registerTool(
    'quote',
    {
      description: 'A signed 5-minute, single-use quote for a Store product: USD, sats at the live BSV rate and the MNEE amount. Nothing is paid. Opens the account\'s BRC-100 wallet to sign (needs BWALLETX_PASSPHRASE; paired accounts are refused).',
      inputSchema: { product, fields: productFields, account },
    },
    wrap(async (o: { product: storeBuy.Product; fields?: Record<string, unknown>; account?: string }) => needPass() ?? storeBuy.quote(o)),
  );
  server.registerTool(
    'buy_product',
    {
      description:
        'Buy a Store product from the account\'s BRC-100 wallet: quote → check (price within maxUsd, sats match our BSV rate) → gate → the Store records the payment → the wallet broadcasts it → claim → granted to this identity key once the network has it, with a Store receipt. A result with pending: true is NOT bought yet: don\'t pay again, it completes once the network has the payment. Gated like send: per-call limit (BWALLETX_MCP_MAX_USD, default $5, so the $99 edition needs it raised), kill switch, daily cap, rate limit, strategy rules; paper mode refuses. dryRun quotes and builds only. Named buy_product because `buy` is the BSV-21 token buy.',
      inputSchema: { product, fields: productFields, maxUsd: z.number().positive(), account, dryRun },
    },
    wrap(async (o: { product: storeBuy.Product; fields?: Record<string, unknown>; maxUsd: number; account?: string; dryRun?: boolean }) => overLimit(o.maxUsd, 'spends') ?? needPass(o.dryRun) ?? storeBuy.buy(o)),
  );
  server.registerTool(
    'pairing_status',
    { description: 'Whether an account is paired with a phone and in which mode (agent, or brc100 main wallet), with scopes, expiry and mint/caps limits (read-only, never secrets). Pairing itself is a human step (`bwalletx login` / `pair --main`).', inputSchema: { account } },
    wrap(({ account: a }: { account?: string }) => b1.pairingStatus(a)),
  );
  server.registerTool(
    'serve_status',
    { description: 'Whether something is listening on the `bwalletx serve` BRC-100 port (default 3321) (read-only). Starting/stopping serve is a human step.', inputSchema: { port: z.number().int().positive().max(65535).optional() } },
    wrap(({ port }: { port?: number }) => b1.serveStatus(port ?? 3321)),
  );
  // bRecordX: report on and pause the recorder (Claude Code, Cursor, Codex). Turning it on, or changing whose key records are sealed
  // to, is a human step (`bwalletx record on`): an agent must never be able to send your records to another key.
  server.registerTool(
    'record_status',
    { description: 'bRecordX: is recording on and for which tools (Claude Code, Cursor, Codex; every turn sealed so only your bWalletX can open it), whose key, how many records, the folder (read-only).' },
    wrap(() => rec.recordStatus()),
  );
  server.registerTool(
    'record_list',
    { description: 'bRecordX: the newest sealed records (time, size, file). The text is sealed; open records on brecordx.com with your wallet.', inputSchema: { n: z.number().int().min(1).max(500).optional() } },
    wrap(({ n }: { n?: number }) => rec.recordList(n ?? 20)),
  );
  server.registerTool(
    'record_pause',
    { description: 'bRecordX: stop recording turns (every tool) until record_resume (or `bwalletx record resume`). Use when the person asks not to record.' },
    wrap(() => rec.recordPause()),
  );
  server.registerTool(
    'record_resume',
    { description: 'bRecordX: record again after a pause. Only when the person asks for it.' },
    wrap(() => rec.recordResume()),
  );
  return server;
}
