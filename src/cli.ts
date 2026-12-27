#!/usr/bin/env node
import './quiet.js';
import { banner } from './brand.js';
import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import * as act from './actions.js';
import * as mint from './mint.js';
import * as sell from './sell.js';
import { NOT_PRICED_LABEL, isDirectoryOnly } from './directoryOnly.js';
import * as b1 from './brc100Actions.js';
import { login, pingPhone, unpair } from './paired.js';
import { agentRun } from './agent.js';
import { confirm } from './passphrase.js';
import { keyFilePath, allStopped, readConfig, resolveAccount, writeConfig, appendLog } from './store.js';
import * as og from './ownerGate.js';

const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

const program = new Command();
let asJson = false;
const print = (v: unknown, human?: () => string) => console.log(asJson || !human ? JSON.stringify(v, null, 2) : human());
// Pairing finishes only on a yes here (see LoginOptions.confirmCode), so it needs a terminal to ask in.
const askCode = (code: string) => confirm(`Does your phone show the code ${code}?`);
const needTerminal = () => {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal: you confirm the pairing code there.');
};
const usd = (n: number | null | undefined) => (n == null ? '—' : n >= 0.01 || n === 0 ? `$${n.toFixed(2)}` : `$${n.toPrecision(3)}`);
const run =
  <A extends unknown[]>(fn: (...a: A) => Promise<void> | void) =>
  async (...a: A) => {
    try {
      await fn(...a);
    } catch (e) {
      console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
  };

program
  .name('bwalletx')
  .description('bWalletX CLI: run bWalletX agent accounts from the command line (standalone mode)')
  .version(VERSION)
  .option('--json', 'machine-readable output')
  .hook('preAction', (cmd) => {
    asJson = !!cmd.opts().json;
  });

program
  .command('login')
  .description('pair with bWalletX on your phone: keys stay on the phone (scan the QR from your agent account)')
  .option('-a, --account <name>', 'local name for this paired account', 'phone')
  .option('--open-qr', 'also open the QR as an image (for terminals whose fonts break the text QR)')
  .option('--full-qr', 'QR the full pairing link (bWalletX older than 5.2.56 reads only that)')
  .option('--qr <style>', 'how to draw the QR: small (half-blocks) or solid (one module per character; for terminals that space lines apart)')
  .action(
    run(async (o: { account: string; openQr?: boolean; fullQr?: boolean; qr?: string }) => {
      needTerminal();
      const owner = await og.requireOwner(`pair a phone account as "${o.account}"`);
      if (!asJson) await banner();
      const p = await login(o.account, { confirmCode: askCode, openQr: o.openQr, fullQr: o.fullQr, qrStyle: o.qr === 'small' || o.qr === 'solid' ? o.qr : undefined });
      og.approveNewAccount(owner, p.name);
      console.log(`\nPaired "${p.name}" with ${p.account}: ${p.scopes.join(', ')} until ${new Date(p.expiresAt).toLocaleDateString()}.`);
      console.log('Keep bWalletX open on that account while the CLI works. Try: bwalletx balance --account ' + p.name);
    }),
  );

program
  .command('pair')
  .description('pair bWalletX on your phone as your MAIN wallet: `serve --wallet paired` forwards BRC-100 calls to it')
  .requiredOption('--main', 'pair the main wallet (one wallet: the phone holds the keys and approves)')
  .option('-a, --account <name>', 'local name for this pairing', 'main')
  .action(
    run(async (o: { account: string }) => {
      needTerminal();
      const owner = await og.requireOwner(`pair your main wallet as "${o.account}"`);
      if (!asJson) await banner();
      const p = await login(o.account, { mode: 'brc100', confirmCode: askCode });
      og.approveNewAccount(owner, p.name);
      console.log(`\nPaired "${p.name}" with ${p.account} as your main wallet until ${new Date(p.expiresAt).toLocaleDateString()}.`);
      console.log(`Serve it to sites: bwalletx serve --wallet paired --account ${p.name} --origin <site>. Revoke: bwalletx logout --account ${p.name}`);
    }),
  );

program
  .command('logout')
  .description('unpair a paired account (also disconnects it on the phone)')
  .option('-a, --account <name>', 'paired account', 'phone')
  .action(run(async (o: { account: string }) => (await unpair(o.account), console.log(`Unpaired ${o.account}.`))));

program
  .command('ping')
  .description('check a paired account: is the pairing service reachable, is the phone connected, does it answer?')
  .option('-a, --account <name>', 'paired account', 'phone')
  .action(run(async (o: { account: string }) => {
    if (!(await pingPhone(o.account))) process.exitCode = 1;
  }));

const key = program.command('key').description('agent account key files');
key
  .command('import <file>')
  .description('import an agent account key file exported by bWalletX (bwalletx.agentkey/1)')
  .action(
    run(async (file: string) => {
      const owner = await og.requireOwner(`import the key file ${file}`);
      const a = await act.importKey(file);
      og.approveNewAccount(owner, a.name);
      print(a, () => `Imported "${a.name}"\n  pay address: ${a.payAddress}\n  ord address: ${a.ordAddress}\n  stored: ${keyFilePath(a.name)} (encrypted, mode 600)`);
    }),
  );

key
  .command('new <name>')
  .description('make a fresh agent account on this machine: new keys in an encrypted key file (keep it), then imported')
  .option('--out <file>', 'where to write the key file', '<name>.key.json')
  .action(
    run(async (name: string, o: { out: string }) => {
      const out = o.out === '<name>.key.json' ? `${name}.key.json` : o.out;
      const owner = await og.requireOwner(`make a new agent account "${name}"`);
      const a = await act.newKey(name, out, process.env.BWALLETX_PASSPHRASE || undefined);
      og.approveNewAccount(owner, a.name);
      print(a, () => `Made "${a.name}"\n  identity key: ${a.identityKey}\n  pay address: ${a.payAddress}\n  ord address: ${a.ordAddress}\n  key file: ${out} (keep it; it is the only copy of these keys)\n  stored: ${keyFilePath(a.name)} (encrypted, mode 600)`);
    }),
  );

key
  .command('info <account>')
  .description('public details only: identity key, pay and ord addresses, cap and approval threshold')
  .action(
    run((name: string) => {
      const a = resolveAccount(name);
      const info = {
        name: a.name,
        identityKey: a.identityKey ?? null,
        payAddress: a.payAddress,
        payPubkey: a.payPubkey ?? null,
        ordAddress: a.ordAddress,
        dailyCapUsd: a.dailyCapUsd,
        approveAboveUsd: a.approveAboveUsd ?? null,
      };
      print(info, () =>
        [
          `${a.name}`,
          `  identity key: ${info.identityKey ?? '(re-import the key file to record it)'}`,
          `  pay address: ${a.payAddress}`,
          `  pay pubkey: ${info.payPubkey ?? '(re-import the key file to record it)'}`,
          `  ord address: ${a.ordAddress}`,
          `  daily cap: ${a.dailyCapUsd ? `$${a.dailyCapUsd}` : 'none'}`,
          `  owner approval above: ${info.approveAboveUsd != null ? `$${info.approveAboveUsd}` : 'none'}`,
        ].join('\n'),
      );
    }),
  );

program
  .command('accounts')
  .description('list imported agent accounts')
  .action(
    run(() => {
      const rows = act.listAccounts();
      print(rows, () =>
        rows.length
          ? rows
              .map((a) => `${a.default ? '*' : ' '} ${a.name.padEnd(14)} ${a.payAddress}  ${a.stopped ? 'STOPPED ' : ''}${a.dailyCapUsd ? `cap $${a.dailyCapUsd}/day  ` : ''}${a.strategy ?? 'no strategy'}`)
              .join('\n')
          : 'No accounts yet. Run `bwalletx key import <file>`.',
      );
    }),
  );

program
  .command('default <account>')
  .description('set the default account')
  .action(
    run((name: string) => {
      resolveAccount(name);
      const c = readConfig();
      c.defaultAccount = name;
      writeConfig(c);
      console.log(`Default account: ${name}`);
    }),
  );

program
  .command('approve-above <account> <usd>')
  .description('refuse single spends above this many USD until the owner approves them ("off" to clear; raising or clearing needs the owner PIN)')
  .action(run(async (name: string, v: string) => console.log(await og.setApproveAbove(name, v))));

program
  .command('ratelimit <account> <perHour>')
  .description('spending actions per hour for one account (a number, "off" = no limit, "default" = 30; raising needs the owner PIN)')
  .action(run(async (name: string, v: string) => console.log(await og.setRateLimit(name, v))));

program
  .command('cap <account> <usdPerDay>')
  .description('set an account daily cap in USD ("off" to clear; lowering is free, raising or clearing needs the owner PIN)')
  .action(run(async (name: string, v: string) => console.log(await og.setCap(name, v))));

const owner = program.command('owner').description('the owner PIN that guards every loosening of a safety setting');
owner
  .command('setup')
  .description('set the owner PIN (once) and sign your current settings; run it in your own terminal')
  .action(run(async () => void (await og.setupOwner())));
owner
  .command('change')
  .description('change the owner PIN (asks for the old one)')
  .action(run(async () => console.log(await og.ownerChange())));
owner
  .command('sign')
  .description('review the limits in config.json and sign them as the owner (owner PIN)')
  .action(run(async () => console.log(await og.ownerSign())));
owner
  .command('status')
  .description('whether a PIN is set, whether the signed settings check out, and the limits the gate enforces')
  .action(
    run(() => {
      const s = og.ownerStatus();
      const lim = (e: { dailyCapUsd: number | null; ratePerHour: number; approveAboveUsd: number | null; stopped: boolean }) =>
        `cap ${e.dailyCapUsd == null ? 'none' : `$${e.dailyCapUsd}/day`}, ${e.ratePerHour === 0 ? 'no rate limit' : `${e.ratePerHour}/hour`}, approve above ${e.approveAboveUsd == null ? 'none' : `$${e.approveAboveUsd}`}${e.stopped ? ', STOPPED' : ''}`;
      print(s, () =>
        [
          `owner PIN: ${s.pin}${'why' in s && s.why ? ` (${s.why})` : ''}`,
          `kill switch: ${s.stopped ? 'ON (everything refused)' : 'off'}`,
          ...s.accounts.map((a) => `  ${a.name}: ${lim(a.effective)}${a.strategy ? `; strategy "${a.strategy.name}" (${a.strategy.mode}${a.strategy.mode === 'live' ? (a.strategy.approved ? ', approved' : ', NOT approved: refused') : ''})` : ''}`),
          s.state === 'unset' ? 'Set a PIN with `bwalletx owner setup`. Until then the defaults apply ($10/day, 30/hour, strategies on paper).' : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }),
  );

program
  .command('balance')
  .description('BSV and BSV-21 token balances, in USD')
  .option('-a, --account <name>')
  .action(
    run(async (o: { account?: string }) => {
      const b = await act.balance(o.account);
      print(b, () =>
        [
          `${b.account}  (BSV ${usd(b.bsvUsd)})`,
          `  BSV     ${(b.bsv.sats / 1e8).toFixed(8)}  ${usd(b.bsv.usd)}`,
          ...b.tokens.map((t) => `  ${(t.sym ?? t.id.slice(0, 10)).padEnd(7)} ${t.amount}  ${isDirectoryOnly(t.id) ? NOT_PRICED_LABEL : usd(t.valueUsd)}`),
          `  total   ${usd(b.totalUsd)}`,
          ...(b.paper ? [`  paper book: cash ${usd(b.paper.cashUsd)}, tokens ${JSON.stringify(b.paper.tokens)}`] : []),
        ].join('\n'),
      );
    }),
  );

program
  .command('price <tokenId>')
  .description('floor price of a BSV-21 token')
  .action(
    run(async (id: string) => {
      const p = await act.price(id);
      print(p, () => `${p.sym ?? p.id}: ${p.floorUsdPerToken === null ? 'no listings' : `${usd(p.floorUsdPerToken)} per token (${p.floorSatsPerToken!.toPrecision(4)} sats), ${p.listings} listings`}`);
    }),
  );

program
  .command('send <usd> <to>')
  .description('send BSV worth <usd> dollars to an address or paymail')
  .option('-a, --account <name>')
  .option('-y, --yes', 'do not ask for confirmation')
  .action(
    run(async (amount: string, to: string, o: { account?: string; yes?: boolean }) => {
      const n = Number(amount.replace(/^\$/, ''));
      const a = resolveAccount(o.account);
      if (!o.yes && !(await confirm(`Send $${n} of BSV from ${a.name} to ${to}?`))) throw new Error('Not confirmed (pass --yes to skip)');
      const r = await act.send(n, to, a.name);
      print(r, () => r.text + (r.txid ? `\n  https://whatsonchain.com/tx/${r.txid}` : ''));
      if (!r.ok) process.exitCode = 1;
    }),
  );

program
  .command('buy <tokenId>')
  .description('buy a BSV-21 token for at most --max-usd (cheapest whole buyable listing; +1% market fee)')
  .requiredOption('--max-usd <n>', 'most dollars to spend')
  .option('-a, --account <name>')
  .option('-y, --yes', 'do not ask for confirmation')
  .option('--dry-run', 'build and verify against the real listing with throwaway keys and synthetic funding; never broadcasts')
  .action(
    run(async (id: string, o: { maxUsd: string; account?: string; yes?: boolean; dryRun?: boolean }) => {
      const skip = o.yes || !!process.env.BWALLETX_YES;
      const r = await act.buy(id, Number(o.maxUsd.replace(/^\$/, '')), o.account, Date.now(), { dryRun: o.dryRun, ...(!skip && { confirm }) });
      print(r, () => r.text + (r.txid ? `\n  https://whatsonchain.com/tx/${r.txid}` : ''));
      if (!r.ok) process.exitCode = 1;
    }),
  );

program
  .command('buy-listing <outpoint>')
  .description('buy one 1Sat listing (ordinal or BSV-21) by its outpoint with the account BRC-100 wallet (+1% market fee)')
  .option('--max-usd <n>', 'refuse if the total with fees is over this')
  .option('-a, --account <name>', 'agent account (its BRC-100 wallet signs)')
  .option('-y, --yes', 'do not ask for confirmation')
  .option('--dry-run', 'build the purchase transaction, sign and broadcast nothing')
  .action(
    run(async (outpoint: string, o: { maxUsd?: string; account?: string; yes?: boolean; dryRun?: boolean }) => {
      const skip = o.yes || !!process.env.BWALLETX_YES;
      printSell(await sell.buyListing({ account: o.account, outpoint, dryRun: o.dryRun, ...(o.maxUsd !== undefined && { maxUsd: Number(o.maxUsd.replace(/^\$/, '')) }), ...(!skip && { confirm }) }));
    }),
  );

const printSell = (r: sell.SellResult) => {
  print(r, () =>
    [
      r.text,
      ...(r.built ? [`  built: ${r.built.description}`, ...r.built.outputs.map((x, i) => `    out ${i}: ${String(x.satoshis).padStart(9)} sats  ${x.description ?? ''}`)] : []),
      ...(r.txid ? [`  https://whatsonchain.com/tx/${r.txid}`] : []),
    ].join('\n'),
  );
  if (!r.ok) process.exitCode = 1;
};

program
  .command('list <outpoint>')
  .description('list an ordinal, OpNS name or BSV-21 token output from the account wallet on the 1Sat order book (OrdLock v2)')
  .requiredOption('--price <sats>', 'asking price in sats (whole listing)')
  .option('--amount <n>', 'BSV-21 only: list this many tokens from the output (default: all of it)')
  .option('-a, --account <name>', 'agent account (its BRC-100 wallet signs)')
  .option('-y, --yes', 'do not ask for confirmation')
  .option('--dry-run', 'build the listing transaction, sign and broadcast nothing')
  .action(
    run(async (outpoint: string, o: { price: string; amount?: string; account?: string; yes?: boolean; dryRun?: boolean }) => {
      const skip = o.yes || !!process.env.BWALLETX_YES;
      printSell(await sell.listForSale({ account: o.account, outpoint, priceSats: Number(o.price), amount: o.amount, dryRun: o.dryRun, ...(!skip && { confirm }) }));
    }),
  );

program
  .command('unlist <outpoint>')
  .description('cancel one of the account\'s listings; the item returns to its wallet')
  .option('-a, --account <name>', 'agent account')
  .option('-y, --yes', 'do not ask for confirmation')
  .option('--dry-run', 'build the cancel transaction, sign and broadcast nothing')
  .action(
    run(async (outpoint: string, o: { account?: string; yes?: boolean; dryRun?: boolean }) => {
      const skip = o.yes || !!process.env.BWALLETX_YES;
      printSell(await sell.unlist({ account: o.account, outpoint, dryRun: o.dryRun, ...(!skip && { confirm }) }));
    }),
  );

program
  .command('listings')
  .description('the account\'s open 1Sat listings (wallet OrdLock outputs + BSV-21 listings made here), with live status')
  .option('-a, --account <name>', 'agent account')
  .action(
    run(async (o: { account?: string }) => {
      const r = await sell.myListings(o.account);
      print(r, () =>
        r.listings.length
          ? [`${r.account}: ${r.listings.length} listing(s)`, ...r.listings.map((l) => `  ${l.outpoint}  ${l.kind.padEnd(7)} ${l.token && isDirectoryOnly(l.token.id) ? NOT_PRICED_LABEL.padStart(17) + ' ' : `${(l.priceSats ?? '?').toLocaleString().padStart(12)} sats`}  ${usd(l.priceUsd).padStart(8)}  ${l.status.padEnd(7)} ${l.token ? `${l.token.amount} ${l.token.sym ?? l.token.id}` : (l.name ?? '')}`)].join('\n')
          : `${r.account}: no listings`,
      );
    }),
  );

const printSummary = (r: mint.Summary) =>
  print(r, () => {
    if (r.dryRun)
      return r.estimate
        ? `Dry run: ${r.estimate.sats.toLocaleString()} sats at ${r.estimate.satsPerKb} sat/kB${r.estimate.usd !== null ? ` ≈ ${usd(r.estimate.usd)}` : ''} (incl. the 1% mint fee; first item ×2 when it creates the collection). Nothing sent.`
        : 'Dry run.';
    return [
      `Minted ${r.minted.length}${r.skipped.length ? `, skipped ${r.skipped.length} already minted` : ''}.`,
      ...(r.collectionId ? [`Collection: ${r.collectionId}`] : []),
      ...r.minted.map((m) => `  ${m.title.padEnd(40)} ${m.txid}`),
      `Total: ${r.totalSats.toLocaleString()} sats ${usd(r.totalUsd)}`,
    ].join('\n');
  });

const collectionOf = mint.collectionOf;

program
  .command('mint <files...>')
  .description('mint files as NFTs on your paired phone (pairing scope "Mint NFTs"; the phone signs within its limits)')
  .option('-a, --account <name>', 'paired account')
  .option('--collection <name>', 'create this collection with the first file and add the rest to it')
  .option('--collection-id <id>', 'add to an existing collection of yours (<txid>_<vout>)')
  .option('--title <title>', 'title (one file only)')
  .option('--title-from-filename', 'title each item from its file name')
  .option('--description <text>', 'description for every item')
  .option('--dry-run', 'print sizes and the cost estimate only; nothing is sent')
  .option('--already-minted', 'an earlier mint got no answer and it IS on the phone: skip it')
  .option('--not-minted', 'an earlier mint got no answer and it is NOT on the phone: mint it')
  .action(
    run(async (files: string[], o: { account?: string; collection?: string; collectionId?: string; title?: string; titleFromFilename?: boolean; description?: string; dryRun?: boolean; alreadyMinted?: boolean; notMinted?: boolean }) => {
      const items = mint.itemsFor(files, o);
      printSummary(await mint.runMint(items, { account: o.account, collection: collectionOf(o), description: o.description, dryRun: o.dryRun, unanswered: mint.unansweredOf(o), out: asJson ? () => {} : console.log }));
    }),
  );

program
  .command('mint-manifest <manifest>')
  .description('mint every entry of a manifest ([{ title, file, sha256? }]) in order; resumable via <manifest>.progress.json')
  .option('-a, --account <name>', 'paired account')
  .option('--collection <name>', 'create this collection with the first entry and add the rest to it')
  .option('--collection-id <id>', 'add every entry to an existing collection of yours')
  .option('--description <text>', 'description for every item')
  .option('--dry-run', 'print sizes and the cost estimate only; nothing is sent')
  .option('--already-minted', 'an earlier mint got no answer and it IS on the phone: skip it')
  .option('--not-minted', 'an earlier mint got no answer and it is NOT on the phone: mint it')
  .action(
    run(async (manifest: string, o: { account?: string; collection?: string; collectionId?: string; description?: string; dryRun?: boolean; alreadyMinted?: boolean; notMinted?: boolean }) => {
      const progressPath = mint.progressPathFor(manifest);
      printSummary(
        await mint.runMint(mint.readManifest(manifest), {
          account: o.account,
          collection: collectionOf(o),
          description: o.description,
          dryRun: o.dryRun,
          unanswered: mint.unansweredOf(o),
          progressPath,
          out: asJson ? () => {} : console.log,
        }),
      );
      if (!o.dryRun && !asJson) console.log(`Progress: ${progressPath} (rerun the same command to resume)`);
    }),
  );

const strategy = program.command('strategy').description('load, show or unload a bwalletx.strategy/1 file');
strategy
  .command('load <file>')
  .option('-a, --account <name>')
  .option('--live', 'run live with real money (default: paper, $100 pretend book)')
  .action(
    run(async (file: string, o: { account?: string; live?: boolean }) => {
      // Live = real money: the owner PIN at a terminal (BWALLETX_YES does not skip it). So does paper over a live one.
      const name = resolveAccount(o.account).name;
      const owner = o.live
        ? await og.requireOwner(`load ${file} LIVE (real money) into ${name}`)
        : act.strategyNeedsOwner(name)
          ? await og.requireOwner(`replace ${name}'s live strategy with ${file} on paper`)
          : undefined;
      const r = await act.strategyLoad(file, o.account, !!o.live, undefined, owner);
      if (owner && r.mode === 'live') og.approveLiveStrategy(owner, r.account);
      print(r, () => `Loaded "${r.strategy.name}" v${r.strategy.version} into ${r.account} (${r.mode}${r.mode === 'paper' ? ', $100 paper book' : ''})`);
    }),
  );
strategy
  .command('show')
  .option('-a, --account <name>')
  .action(run(async (o: { account?: string }) => print(await act.strategyShow(o.account))));
strategy
  .command('unload')
  .option('-a, --account <name>')
  .action(
    run(async (o: { account?: string }) => {
      const name = resolveAccount(o.account).name;
      const owner = act.strategyNeedsOwner(name) ? await og.requireOwner(`unload ${name}'s live strategy`) : undefined;
      console.log(act.strategyUnload(name, owner) ? 'Unloaded' : 'No strategy loaded');
    }),
  );

program
  .command('agent')
  .description('run an account\'s strategy unattended')
  .command('run <account>')
  .option('--interval <sec>', 'seconds between checks (min 30)', '300')
  .option('--once', 'run one check and exit')
  .action(run((name: string, o: { interval: string; once?: boolean }) => agentRun(name, Number(o.interval), { once: o.once })));

program
  .command('log')
  .description('activity log (~/.bwalletx/log/<account>.jsonl)')
  .option('-a, --account <name>')
  .option('-n, --limit <n>', 'entries', '50')
  .action(
    run(async (o: { account?: string; limit: string }) => {
      const rows = await act.log(o.account, Number(o.limit));
      print(rows, () =>
        rows.map((e) => `${new Date(e.at).toISOString()}  ${e.action.padEnd(12)} ${e.detail}${e.usd ? `  [${usd(e.usd)}]` : ''}${e.rule ? `  (${e.rule})` : ''}${e.txid ? `  ${e.txid}` : ''}${e.note ? `\n    ${e.note}` : ''}`).join('\n') || 'No activity',
      );
    }),
  );

program
  .command('unconfirmed')
  .description("payments that may or may not have gone out: looks each one up on the network and says what to do. They count toward the limits until that is known. Also lists coins held for a payment that was never sent")
  .option('-a, --account <name>')
  .option('--not-sent <id>', 'you are sure this one was never sent: stop counting it (owner PIN)')
  .option('--release <id>', 'give back the coins of a payment that was built and never sent (owner PIN)')
  .action(
    run(async (o: { account?: string; notSent?: string; release?: string }) => {
      const u = await import('./unconfirmed.js');
      if (o.notSent) {
        const owner = await og.requireOwner(`take payment ${o.notSent} off the limits as never sent`);
        const text = await u.markNotSent(o.account, o.notSent, owner);
        return print({ id: o.notSent, text }, () => text);
      }
      if (o.release) {
        const owner = await og.requireOwner(`release held payment ${o.release}`);
        const text = await u.releaseHeld(o.account, o.release, owner);
        return print({ id: o.release, text }, () => text);
      }
      const rows = await u.checkUnconfirmed(o.account);
      print(rows, () => rows.map((r) => `${r.id}  ${new Date(r.at).toISOString()}  ${usd(r.usd)}  ${r.detail}${r.txid ? `\n    ${r.txid}` : ''}\n    ${r.text}`).join('\n') || 'Every payment is accounted for.');
    }),
  );
program
  .command('sync')
  .description("fetch merkle proofs for the agent wallet's unproven txs (fixes \"Maximum BEEF depth exceeded\"); nothing is broadcast")
  .option('-a, --account <name>', 'agent account')
  .action(
    run(async (o: { account?: string }) => {
      const { walletSync } = await import('./walletSync.js');
      const { describeSync } = await import('./proofs/proofSync.js');
      const { describeRepair } = await import('./proofs/proofRepair.js');
      const r = await walletSync(o.account);
      print(r, () => [r.sync ? describeSync(r.sync) : 'proof sync: not available for this wallet', r.repair ? describeRepair(r.repair) : ''].filter(Boolean).join('\n'));
    }),
  );
program
  .command('stop')
  .description('kill switch: refuse every spending action (no PIN needed)')
  .action(
    run(() => {
      og.stopAllAgents('stop');
      console.log('All agents stopped. Every spending action is refused until the owner runs `bwalletx resume`.');
    }),
  );
program
  .command('resume')
  .description('turn the kill switch off (owner PIN, in your own terminal)')
  .action(run(async () => console.log((await og.resumeAll()) + (allStopped() ? ' (still stopped: see `bwalletx owner status`)' : ''))));

program
  .command('mcp')
  .description('run as a stdio MCP server')
  .option('--mint-dir <dir>', 'the only folder MCP `mint` may read files from (default ~/.bwalletx/mint-inbox)')
  .action(
    run(async (o: { mintDir?: string }) => {
      const { runMcp } = await import('./mcp.js');
      await runMcp(VERSION, { mintDir: o.mintDir });
    }),
  );

// BRC-100 mode: the agent account as a full BRC-100 wallet, for sites and scripts (standalone accounts).
const brc100Account = b1.brc100Account;

const brc = program.command('brc100').description('the agent account as a BRC-100 wallet (standalone accounts): fund, balance, withdraw');
brc
  .command('fund')
  .description("move the account's plain BSV (its pay address) into its BRC-100 wallet")
  .option('-a, --account <name>', 'agent account')
  .option('--shared', "use the account's 1Sat Storage wallet (only if the app uses it as active storage)")
  .action(
    run(async (o: { account?: string; shared?: boolean }) => {
      const { name, payAddress, result: r } = await b1.brc100Fund(o.account, o.shared);
      const failed = r.results.filter((x) => !x.success);
      print(r, () => (r.moved || failed.length ? `Moved ${r.moved} coins (${r.sats} sats) into ${name}'s BRC-100 wallet.${failed.map((f) => `\n  ${f.outpoint}: ${f.error}`).join('')}` : `Nothing to move: no BSV at ${payAddress} or the app's receive addresses.`));
    }),
  );
brc
  .command('migrate')
  .description("move the balance of the CLI's old private wallet (0.3.0–0.3.3) into the shared wallet the app uses")
  .option('-a, --account <name>', 'agent account')
  .action(
    run(async (o: { account?: string }) => {
      await og.requireOwner('move the old CLI wallet into the shared wallet');
      const { name, keys, b, w: shared } = await brc100Account(o.account, true);
      const local = await b.openWallet(name, keys);
      try {
        const r = await b.migrateLocalToShared(local, shared, (detail) => appendLog(name, { at: Date.now(), action: 'brc100-migrate-note', detail, usd: 0 }));
        if (r.sats) appendLog(name, { at: Date.now(), action: 'brc100-migrate', detail: `Moved ${r.sats} sats from the CLI wallet into the shared wallet ${r.txid ?? ''}`, usd: 0 });
        print(r, () => (r.sats ? `Moved ${r.sats.toLocaleString()} sats into the shared wallet: ${r.txid}` : 'Nothing to move: the old CLI wallet is empty.'));
      } finally {
        await local.close();
        await shared.close();
      }
    }),
  );
brc
  .command('addresses')
  .description("the addresses this account can take BSV in at: its pay address and the bWalletX app's receive addresses")
  .option('-a, --account <name>', 'agent account')
  .action(
    run(async (o: { account?: string }) => {
      const rows = await b1.brc100Addresses(o.account);
      print(rows, () => rows.map((r) => `${r.address}  ${r.label}`).join('\n'));
    }),
  );
brc
  .command('balance')
  .description("the BRC-100 wallet's spendable BSV")
  .option('-a, --account <name>', 'agent account')
  .option('--shared', "use the account's 1Sat Storage wallet (only if the app uses it as active storage)")
  .action(
    run(async (o: { account?: string; shared?: boolean }) => {
      const r = await b1.brc100Balance(o.account, o.shared);
      print(r, () => `${r.account}: ${r.sats.toLocaleString()} sats (${usd(r.usd)})\n  identity key ${r.identityKey}`);
    }),
  );
brc
  .command('abort <txid>')
  .description("abort a held (noSend) action so its coins come back, e.g. one a site left behind before serve restarted; the wallet refuses if the network already has it")
  .option('-a, --account <name>', 'agent account')
  .option('--shared', "use the account's 1Sat Storage wallet (only if the app uses it as active storage)")
  .action(
    run(async (txid: string, o: { account?: string; shared?: boolean }) => {
      // The owner, at their own terminal: an agent shell could otherwise abort another app's held payment.
      await og.requireOwner(`abort held action ${txid}`);
      const { name, w } = await brc100Account(o.account, o.shared);
      try {
        const r = await w.wallet.abortAction({ reference: txid }, 'bwalletx-cli');
        appendLog(name, { at: Date.now(), action: 'brc100-abort', detail: `aborted held action ${txid}`, usd: 0 });
        if (r.aborted) (await import('./unconfirmed.js')).settleAborted(name, txid);
        print(r, () => `Aborted ${txid}: nothing was sent and its coins are back in the wallet.`);
      } finally {
        await w.close();
      }
    }),
  );
brc
  .command('withdraw <usd> <address>')
  .description('send BSV worth <usd> dollars ("all" for everything) from the BRC-100 wallet to an address')
  .option('-a, --account <name>', 'agent account')
  .option('--shared', "use the account's 1Sat Storage wallet (only if the app uses it as active storage)")
  .action(
    run(async (amount: string, address: string, o: { account?: string; shared?: boolean }) => {
      const r = await b1.brc100Withdraw(amount === 'all' ? 'all' : Number(amount), address, o.account, o.shared);
      print(r, () => `Sent ${r.sats.toLocaleString()} sats to ${address}: ${r.txid}`);
    }),
  );

const pm = program.command('paymail').description('name@bwalletx.com for an agent account');
pm.command('register <alias>')
  .description("claim <alias>@bwalletx.com for an agent key-file account (signed by its identity key; 5+ characters are free)")
  .option('-a, --account <name>', 'agent account')
  .action(
    run(async (alias: string, o: { account?: string }) => {
      const { readConfig, resolveAccount } = await import('./store.js');
      const { isPaired } = await import('./paired.js');
      const { unlock } = await import('./actions.js');
      const { registerPaymail } = await import('./paymail.js');
      const n = o.account ?? readConfig().defaultAccount ?? Object.keys(readConfig().accounts)[0];
      if (!n) throw new Error('No accounts yet.');
      if (isPaired(n)) throw new Error(`"${n}" is paired: its keys stay on the phone; claim the paymail in the app.`);
      const acct = resolveAccount(n);
      const keys = await unlock(n);
      const paymail = await registerPaymail(keys.identityPk, alias, acct.ordAddress);
      print({ account: n, paymail }, () => `${n}: ${paymail}`);
    }),
  );

program
  .command('repair')
  .description("after a failed broadcast: re-send the wallet's unsent txs to ARC (with their parents) and free coins that failed, never-broadcast actions locked (checked unspent on chain)")
  .option('-a, --account <name>', 'agent account')
  .action(
    run(async (o: { account?: string }) => {
      const r = await b1.brc100Repair(o.account);
      print(r, () =>
        [
          `${r.account}: re-sent ${r.rebroadcast.filter((x) => x.ok).length} of ${r.rebroadcast.length} unsent transactions`,
          ...(r.landed.length ? [`${r.landed.length} actions marked failed were on chain after all: now tracked`, ...r.landed.map((x) => `  landed ${x.txid}`)] : []),
          ...r.rebroadcast.map((x) => `  ${x.ok ? 'ok    ' : 'FAILED'} ${x.txid} ${x.detail ?? ''}`),
          `freed ${r.freed.length} locked coins (${r.freed.reduce((n, x) => n + x.satoshis, 0)} sats)`,
          ...r.skipped.map((x) => `  skipped ${x.outpoint}: ${x.reason}`),
        ].join('\n'),
      );
    }),
  );

program
  .command('stamp <file>')
  .description("put the file's SHA-256 on chain (one OP_RETURN, bwx.stamp/1) from an agent key-file account; prints the txid. Only the hash goes on chain")
  .option('-a, --account <name>', 'agent account (key file; paired accounts are refused)')
  .option('--register <path>', 'append a row to this Markdown register (created if missing)')
  .action(
    run(async (file: string, o: { account?: string; register?: string }) => {
      const { stampFile } = await import('./stamp.js');
      const r = await stampFile(file, o);
      print(r, () => `Stamped ${r.file}
  sha256 ${r.sha256}
  txid   ${r.txid}
  account ${r.account} at ${r.timestamp}`);
    }),
  );

program
  .command('verify <file> <txid>')
  .description("recheck a file against a stamp on chain: does that transaction carry this file's SHA-256?")
  .action(
    run(async (file: string, txid: string) => {
      const { verifyStamp } = await import('./stamp.js');
      const r = await verifyStamp(file, txid);
      print(r, () =>
        r.match
          ? `Match: ${r.file} (${r.sha256}) is stamped in ${r.txid}${r.blockTime ? `, mined ${r.blockTime}` : ', not mined yet'} (${r.confirmations} confirmations)`
          : `NO MATCH: ${r.txid} ${r.stamped ? `stamps ${r.stamped}` : 'carries no bwx.stamp/1 output'}, the file hashes to ${r.sha256}`,
      );
      if (!r.match) process.exitCode = 1;
    }),
  );

program
  .command('serve')
  .description('serve the agent account as a BRC-100 wallet on http://localhost:3321 for the sites you allow')
  .option('-a, --account <name>', 'agent account')
  .option('--wallet <kind>', 'local (the CLI wallet), shared (1Sat Storage) or paired (forward to your phone: `bwalletx pair --main`)')
  .option('--shared', 'alias for --wallet shared')
  .option('-o, --origin <host...>', 'sites allowed to use the wallet, e.g. www.tokenblaster.lol localhost:3000 (each must also pair)')
  .option('--list-pairings', 'list the sites paired with serve, then exit')
  .option('--revoke <origin>', "revoke a site's pairing token, then exit")
  .option('-p, --port <n>', 'port', '3321')
  .option('--max-usd <n>', 'most one payment from a site may move, in USD', '1')
  .option('--budget-usd <n>', 'most this serve session may move in total, in USD', '5')
  .option('--max-fee-sats <n>', 'most network fee one payment may pay, in sats (local/shared wallet)', '10000')
  .option('--allow-token-transfers', 'let sites move BSV-21 tokens / ordinals (the USD caps cannot value them)')
  .option('--login-key <identityKey...>', 'server identity keys the one allowed site may log in to (BRC-103); none: no login signatures')
  .action(
    run(async (o: { loginKey?: string[]; account?: string; origin?: string[]; listPairings?: boolean; revoke?: string; port: string; shared?: boolean; wallet?: string; maxUsd: string; budgetUsd: string; maxFeeSats: string; allowTokenTransfers?: boolean }) => {
      const sp = await import('./servePairing.js');
      if (o.listPairings) {
        const all = sp.listPairings();
        if (!all.length) console.log('No sites paired.');
        for (const p of all) console.log(`${p.origin}  paired ${new Date(p.createdAt).toISOString()}`);
        return;
      }
      if (o.revoke) {
        const host = o.revoke.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
        console.log(sp.revokePairing(host) ? `Revoked ${host}.` : `${host} was not paired.`);
        return;
      }
      if (!o.origin?.length) throw new Error('serve needs --origin <host...> (or --list-pairings / --revoke <origin>)');
      const origins = o.origin;
      await og.requireOwner(`serve this wallet to ${origins.join(', ')}${o.loginKey?.length ? ` and sign logins to ${o.loginKey.join(', ')}` : ''}`);
      const confirmPairing = async ({ origin, code }: { origin: string; code: string }) => {
        if (!process.stdin.isTTY) {
          console.log(`Pairing request from ${origin} refused: serve has no terminal to ask in.`);
          return false;
        }
        const { createInterface } = await import('node:readline/promises');
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          console.log(`\nPairing request from ${origin}`);
          console.log(`  code ${code}  (the site must show the same code; if it doesn't, answer N)`);
          const a = await rl.question('  Let this site use the wallet? [y/N] ');
          return /^y(es)?$/i.test(a.trim());
        } finally {
          rl.close();
        }
      };
      const limits = { maxUsdPerAction: Number(o.maxUsd), sessionBudgetUsd: Number(o.budgetUsd), maxFeeSats: Number(o.maxFeeSats), allowTokenTransfers: !!o.allowTokenTransfers, loginKeys: o.loginKey, confirmPairing };
      if (!(limits.maxUsdPerAction >= 0) || !(limits.sessionBudgetUsd >= 0)) throw new Error('--max-usd and --budget-usd must be numbers >= 0');
      if (!(Number.isInteger(limits.maxFeeSats) && limits.maxFeeSats >= 0)) throw new Error('--max-fee-sats must be a whole number of sats >= 0');
      const kind = o.wallet ?? (o.shared ? 'shared' : 'local');
      if (!['local', 'shared', 'paired'].includes(kind)) throw new Error(`--wallet must be local, shared or paired (got "${kind}")`);
      if (o.shared && kind !== 'shared') throw new Error('--shared conflicts with --wallet ' + kind);
      const log = (l: string) => console.log(`${new Date().toLocaleTimeString()}  ${l}`);
      if (kind === 'paired') {
        const { readPairing } = await import('./paired.js');
        const n = o.account ?? 'main';
        const p = readPairing(n);
        if (!p) throw new Error(`"${n}" isn't paired. Run \`bwalletx pair --main --account ${n}\` first.`);
        if (p.mode !== 'brc100') throw new Error(`"${n}" is an agent pairing, not a main-wallet one. Run \`bwalletx pair --main\`.`);
        const b = await import('./brc100.js');
        const w = await b.pairedBackend(n);
        await b.serve(w, { account: n, origins, port: Number(o.port), onEvent: log, ...limits });
        console.log(`Your paired bWalletX (${p.account}) is a BRC-100 wallet on http://localhost:${o.port}`);
        console.log(`  allowed: ${origins.join(', ')} (each site pairs once: approve it here; revoke with --revoke <origin>)`);
        console.log('  keys stay on the phone: keep bWalletX open and unlocked; it approves every spend. No local fallback. Ctrl-C to stop.');
        await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
        await w.close();
        return;
      }
      const { name, b, w } = await brc100Account(o.account, kind === 'shared');
      w.startMonitor();
      const sats = await b.walletBalance(w).catch(() => 0);
      await b.serve(w, { account: name, origins, port: Number(o.port), onEvent: (l) => console.log(`${new Date().toLocaleTimeString()}  ${l}`), ...limits });
      console.log(`bWalletX agent "${name}" is a BRC-100 wallet on http://localhost:${o.port}`);
      console.log(`  identity key ${w.identityKey}`);
      console.log(`  balance ${sats.toLocaleString()} sats${sats ? '' : ' (run `bwalletx brc100 fund` to move the pay address in)'}`);
      console.log(`  allowed: ${origins.join(', ')} (each site pairs once: approve it here; revoke with --revoke <origin>)`);
      console.log('  every spend passes the kill switch, daily cap and rate limit; `bwalletx stop` refuses all. Ctrl-C to stop.');
      await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
      await w.close();
    }),
  );

// bRecordX (brecordx.com): seal every Claude Code, Cursor or Codex turn, what you asked and what it answered, to your key.
const rec = program
  .command('record')
  .description('bRecordX: seal every Claude Code, Cursor or Codex turn (what you asked, what it answered) so only your bWalletX can open it');
const short = (k: string | null) => (k ? `${k.slice(0, 8)}…${k.slice(-6)}` : '—');
rec
  .command('on')
  .description('start recording: adds our hooks to Claude Code (~/.claude/settings.json), Cursor (~/.cursor/hooks.json) or Codex (~/.codex/hooks.json); backups are kept')
  .option('--to <identityKey>', 'your bWalletX identity key (brecordx.com shows it, with this command ready to copy)')
  .option('-a, --account <name>', "or: an imported account's identity key")
  .option('--for <tools>', 'which tools, comma-separated: claude, cursor, codex (default: claude)')
  .option('--all', 'every one of Claude Code, Cursor and Codex found on this machine')
  .option('--plugin', 'you installed the bRecordX Claude Code plugin: only set the key, leave settings.json alone')
  .action(
    run(async (o: { to?: string; account?: string; plugin?: boolean; for?: string; all?: boolean }) => {
      const ra = await import('./record/actions.js');
      const session = ra.recordKeyNeedsOwner(o) ? await og.requireOwner('choose whose key your work records are sealed to') : undefined;
      const r = ra.recordOn(o, session);
      print(r, () =>
        [
          `Recording ${r.tools.map((t) => t.tool).join(', ')}. Every turn is sealed to ${short(r.owner)} and saved in ${r.folder}`,
          r.changedOwner ? 'Note: records from now on go to this new key; earlier ones stay sealed to the old one.' : '',
          `Open them on https://brecordx.com with that wallet. Pause: bwalletx record pause · Stop: bwalletx record off`,
          ...r.notes,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }),
  );
rec
  .command('off')
  .description('stop recording: removes our hooks from every tool, leaving the rest of each file as it was (records already made stay)')
  .option('--for <tools>', 'only these tools: claude, cursor, codex')
  .action(
    run(async (o: { for?: string }) => {
      const r = (await import('./record/actions.js')).recordOff(o);
      print(r, () =>
        [
          r.removed ? `Recording is off for ${r.tools.filter((t) => t.removed).map((t) => t.tool).join(', ')}. Your records stay in ${r.folder}` : 'Recording was not on.',
          ...r.tools.filter((t) => t.error).map((t) => `${t.tool}: ${t.error}`),
        ].join('\n'),
      );
    }),
  );
rec
  .command('pause')
  .description('keep the hook but record nothing until `resume`')
  .action(run(async () => print((await import('./record/actions.js')).recordPause(), () => 'Paused. Nothing is recorded until: bwalletx record resume')));
rec
  .command('resume')
  .description('record again after `pause`')
  .action(run(async () => print((await import('./record/actions.js')).recordResume(), () => 'Recording again.')));
rec
  .command('status')
  .description('is recording on, for which tools, whose key, how many records')
  .action(
    run(async () => {
      const s = (await import('./record/actions.js')).recordStatus();
      print(s, () =>
        [
          `Recording: ${!s.recording.length ? 'off' : s.paused ? 'paused' : 'on'}${s.recording.length ? ` (${s.recording.join(', ')})` : ''}${s.plugin && !s.hookInstalled && s.recording.includes('Claude Code') ? ' · Claude Code through the bRecordX plugin' : ''}`,
          s.codexHooksOff ? 'Codex: hooks are switched off in its config.toml ([features] hooks = false), so Codex is not recorded.' : '',
          `Sealed to: ${short(s.owner)}`,
          `Records:   ${s.records}${s.lastRecordAt ? ` (last ${new Date(s.lastRecordAt).toLocaleString()})` : ''}`,
          s.notRecorded ? `Not recorded: ${s.notRecorded} turns that held a wallet secret` : '',
          s.lastError ? `Last error: ${s.lastError}` : '',
          `Folder:    ${s.folder}`,
          `Open them: ${s.openAt}`,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }),
  );
rec
  .command('list')
  .description('your newest records (sealed: open them on brecordx.com)')
  .option('-n <count>', 'how many', '20')
  .action(
    run(async (o: { n: string }) => {
      const l = (await import('./record/actions.js')).recordList(Number(o.n) || 20);
      print(l, () => (l.length ? l.map((e) => `${new Date(e.at).toLocaleString()}  ${e.tool}  ${(e.bytes / 1024).toFixed(1)} KB  ${e.path}`).join('\n') : 'No records yet.'));
    }),
  );
rec
  .command('hook [source]')
  .description('(Claude Code, Cursor or Codex runs this after each turn; you do not need to. source: cursor or codex)')
  .action(async (source?: string) => {
    if (source === 'cursor' || source === 'codex') {
      const { sourceHookMain } = await import('./record/sources.js');
      await sourceHookMain(source);
      return;
    }
    const { hookMain } = await import('./record/hook.js');
    await hookMain();
  });

// bComputeX (bcomputex.com): sell this machine's spare GPU/CPU for BSV. Jobs are chat prompts for allowlisted
// Ollama models the provider pulled; the worker holds a machine token, never a wallet key.
const compute = program
  .command('compute')
  .description('bComputeX: sell spare GPU/CPU for BSV by running chat jobs through your own Ollama');
compute
  .command('start')
  .description('pair this machine (first time) and take jobs until stopped')
  .option('--api <url>', 'bComputeX API', 'https://api.bcomputex.com')
  .option('--name <name>', 'name shown on bcomputex.com (default: this computer’s name)')
  .option('--ollama <url>', 'your Ollama', 'http://127.0.0.1:11434')
  .option('--concurrency <n>', 'jobs at a time', '1')
  .action(
    run(async (o: { api: string; name?: string; ollama: string; concurrency: string }, cmd: Command) => {
      const { computeStart } = await import('./compute/actions.js');
      // Only pass --api when given, so a machine paired with another API keeps using it.
      const api = cmd.getOptionValueSource('api') === 'cli' ? o.api : undefined;
      const r = await computeStart({ api, name: o.name, ollama: o.ollama, concurrency: o.concurrency });
      if (asJson) print(r);
      if (r.exit.reason === 'removed') process.exitCode = 1;
    }),
  );
compute
  .command('status')
  .description('the paired machine, its API, and the Ollama models found')
  .option('--ollama <url>', 'your Ollama', 'http://127.0.0.1:11434')
  .action(
    run(async (o: { ollama: string }) => {
      const s = await (await import('./compute/actions.js')).computeStatus({ ollama: o.ollama });
      print(s, () =>
        [
          s.paired ? `Machine:  ${s.machineId}${s.name ? ` (${s.name})` : ''}, paired ${s.pairedAt ? new Date(s.pairedAt).toLocaleString() : ''}` : 'Machine:  not paired (bwalletx compute start pairs it)',
          s.api ? `API:      ${s.api}` : '',
          `Worker:   ${s.running ? `running (pid ${s.running.pid}, since ${new Date(s.running.startedAt).toLocaleString()})` : 'not running'}`,
          s.ollama.reachable
            ? `Ollama:   ${s.ollama.url}: ${s.ollama.models.length ? s.ollama.models.map((m) => m.name).join(', ') : 'no model bComputeX runs'}${s.ollama.notAllowed.length ? ` (not on the list: ${s.ollama.notAllowed.join(', ')})` : ''}`
            : `Ollama:   not answering at ${s.ollama.url}`,
          `We run:   ${s.allowlist.join(', ')}`,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }),
  );
compute
  .command('stop')
  .description('stop the running worker (it finishes the job in hand first)')
  .action(
    run(async () => {
      const r = (await import('./compute/actions.js')).computeStop();
      print(r, () => (r.stopped ? `Asked the worker (pid ${r.pid}) to stop. It finishes the job in hand first.` : 'No worker is running.'));
    }),
  );
compute
  .command('forget')
  .description('delete this machine’s token (remove the machine on bcomputex.com too)')
  .action(
    run(async () => {
      const r = (await import('./compute/actions.js')).computeForget();
      print(r, () =>
        [
          r.forgotten ? 'Deleted the machine token. Remove the machine on bcomputex.com as well; `compute start` pairs it again.' : 'No machine token was saved.',
          r.running ? 'A worker is still running with the old token: bwalletx compute stop' : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }),
  );

// Bare `bwalletx`: the banner, then help.
if (process.argv.length <= 2) {
  await banner();
  program.outputHelp();
} else {
  await program.parseAsync();
}
