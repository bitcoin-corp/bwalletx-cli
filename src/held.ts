/**
 * Coins the CLI's own wallet is holding for a payment that was built and never sent, read straight from its storage (no
 * key, nothing changed). A process killed between building and sending leaves two kinds:
 *   built      the signed payment itself is stored, unsent: its coins stay held until it is aborted
 *   reserved   only the reservation is stored (the payment was in memory): freed when the wallet is next opened after `until`
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './limits.js';

type Rows = { all: (...a: unknown[]) => unknown[] };
type Sqlite = { prepare: (sql: string) => Rows; close: () => void };
const Database = createRequire(import.meta.url)('better-sqlite3') as new (file: string, o: { readonly: boolean; fileMustExist: boolean }) => Sqlite;

/** Where openWallet (brc100.ts) keeps an account's wallet. */
export const walletFile = (account: string) => join(home(), 'brc100', `${account.replace(/[^\w.-]/g, '_')}.sqlite`);

export type Held = { id: string; kind: 'built' | 'reserved'; at: number; sats: number; coins: number; txid?: string; until?: number; detail?: string };

function read<T>(account: string, none: T, fn: (all: (sql: string, ...a: unknown[]) => unknown[]) => T): T {
  const file = walletFile(account);
  if (!existsSync(file)) return none;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const has = (sql: string) => new Set((db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((t) => t.name)).has(/from (\w+)/.exec(sql)![1]!);
    return fn((sql, ...a) => (has(sql) ? db.prepare(sql).all(...a) : [])); // a wallet made by an older version may lack a table
  } finally {
    db.close();
  }
}

export const heldCoins = (account: string, now = Date.now()): Held[] =>
  read(account, [] as Held[], (all) => {
    const built = all(
      `select t.txid id, t.created_at at, t.description detail, count(o.outputId) coins, coalesce(sum(o.satoshis), 0) sats
       from transactions t left join outputs o on o.spentBy = t.transactionId where t.status = 'nosend' and t.txid is not null group by t.transactionId`,
    ) as { id: string; at: string; detail: string; coins: number; sats: number }[];
    const reserved = all(
      `select b.batchId id, b.created_at at, min(b.expiresAt, b.hardExpiresAt) until, count(o.outputId) coins, coalesce(sum(o.satoshis), 0) sats
       from action_batches b join action_batch_outputs r on r.actionBatchId = b.actionBatchId join outputs o on o.outputId = r.outputId
       where b.status in ('active', 'prepared') group by b.actionBatchId`,
    ) as { id: string; at: string; until: string; coins: number; sats: number }[];
    return [
      ...built.map((r): Held => ({ ...r, kind: 'built', txid: r.id, at: new Date(r.at).getTime() })),
      ...reserved.map((r): Held => ({ ...r, kind: 'reserved', at: new Date(r.at).getTime(), until: new Date(r.until).getTime() })).filter((r) => r.until! > now),
    ];
  });

/** How the wallet's storage has this transaction (its proven_tx_reqs status), or null when it has no record of it. */
export const storedStatus = (account: string, txid: string): string | null =>
  read(account, null as string | null, (all) => (all('select status from proven_tx_reqs where txid = ?', txid) as { status: string }[])[0]?.status ?? null);
