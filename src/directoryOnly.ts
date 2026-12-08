/**
 * Directory-only tokens: the CLI and its MCP tools never price, buy, list or swap them.
 *
 * $SCAMMERS is The Bitcoin Corporation Ltd's own token (RB, 4 Dec and 8 Dec 2026; Holder Terms clause 8.3). bCorp's
 * software must never show, set, quote or recommend a price for it, take orders, list it for sale, keep an order
 * book, match buyers and sellers, offer a swap, or buy or sell it for anyone. People trade it person to person in chat
 * rooms, outside our software.
 *
 * So for these ids: `price`, `buy`, `list`, `buy-listing` (CLI and MCP) and `agent run` refuse with
 * DIRECTORY_ONLY_REFUSAL (code NOT_OFFERED) before any price, listing or wallet is read, and `balance` / `listings`
 * show no price or USD value for them. `send`, `balance`, `unlist` and locks keep working.
 * Pure: no imports, so the money paths (buy.ts, sell.ts, actions.ts) can use it.
 *
 * The same list and wording as the bWalletX app (yours-mobile src/mobile/exchange/directoryOnly.ts, PR #638).
 */

/** $SCAMMERS (BSV-21). */
export const SCAMMERS_ID = '1d468d38277e6a7a80cccdd8719b230b61a1370d3b61c2b2497fa06a7af7c479_0';

const ENTRIES: readonly { id: string; ticker: string; issuer: string }[] = [{ id: SCAMMERS_ID, ticker: 'SCAMMERS', issuer: 'The Bitcoin Corporation Ltd' }];

/** Every directory-only token id (normalised, lowercase `txid_vout`). */
export const DIRECTORY_ONLY_IDS: ReadonlySet<string> = new Set(ENTRIES.map((e) => e.id));

const TOKEN_ID = /^[0-9a-f]{64}_\d{1,6}$/;

/** A token id normalised: trimmed, lowercase, "txid.vout" → "txid_vout", a "bsv21:" prefix dropped. null when it isn't one. */
export const normDirectoryId = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const id = raw
    .trim()
    .toLowerCase()
    .replace(/^bsv21:/, '')
    .replace('.', '_');
  return TOKEN_ID.test(id) ? id : null;
};

/** True for a token the CLI may never price, buy, list or swap. */
export const isDirectoryOnly = (raw: unknown): boolean => {
  const id = normDirectoryId(raw);
  return !!id && DIRECTORY_ONLY_IDS.has(id);
};

/** A ticker ("$SCAMMERS", "scammers") that belongs to a directory-only token. */
export const isDirectoryOnlyTicker = (raw: unknown): boolean => {
  if (typeof raw !== 'string') return false;
  const t = raw.trim().replace(/^\$/, '').toUpperCase();
  return !!t && ENTRIES.some((e) => e.ticker === t);
};

/**
 * What a directory-only token's entry says where a price would be. Not "Not for sale": holders may sell to each
 * other in rooms (CEO, 8 Dec 2026). The app's wording (yours-mobile DirectoryCard.tsx).
 */
export const DIRECTORY_LINE = 'Issued by The Bitcoin Corporation Ltd. Not sold or priced by the issuer.';
/** The short label, where a price column would be. */
export const NOT_PRICED_LABEL = 'Not priced';

/** What a price, buy, sell, list or swap of a directory-only token says instead (the app's wording). */
export const DIRECTORY_ONLY_REFUSAL = 'This token is not offered in this app, or to the public.';

/** The refusal code, as the app's agent pairing returns it. */
export const NOT_OFFERED = 'NOT_OFFERED' as const;

/** The refusal as a tool result. */
export const notOffered = () => ({ ok: false as const, code: NOT_OFFERED, text: DIRECTORY_ONLY_REFUSAL });

/** Thrown where a function returns data, not a result (price, the transaction builders). */
export class NotOfferedError extends Error {
  readonly code = NOT_OFFERED;
  constructor() {
    super(DIRECTORY_ONLY_REFUSAL);
    this.name = 'NotOfferedError';
  }
}

/** Throws NotOfferedError for a directory-only token; does nothing for any other. */
export const assertNotDirectoryOnly = (raw: unknown): void => {
  if (isDirectoryOnly(raw)) throw new NotOfferedError();
};
