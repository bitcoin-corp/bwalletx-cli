/**
 * The one gate every spending action passes, from the CLI, `agent run` and MCP alike:
 *   kill switch / account stopped → daily cap → rate limit (default, or the account's own) → loaded strategy's rules → (paper) fill.
 * Same order and rules as the app's checkAgentAction. Refusals are logged with the rule that refused.
 * In paper mode an allowed action is filled on the paper book and logged, and the caller must NOT sign.
 */
import {
  checkRules,
  dayStart,
  paperFill,
  spendAllowed,
  spentSince,
  spentToday,
  type ActionRequest,
  type AgentLogEntry,
  type Loaded,
  type PaperBook,
  type RuleState,
} from './strategy.js';
import { allStopped, appendLog, getLoaded, getLoadedStrict, getPaper, readLog, resolveAccount, setPaper, type AccountConfig } from './store.js';
import { isUnconfirmed } from './spendLog.js';
import { RATE_LIMIT_PER_HOUR } from './limits.js';
import { effectiveAccount, liveApproved, readOwnerState } from './owner.js';

export { RATE_LIMIT_PER_HOUR };
const HOUR = 3_600_000;

/** Log actions that count toward the rate limit (attempted or done spends, live or paper). */
export const isSpendEntry = (e: AgentLogEntry) => /^(send|buy|sell|list|failed|paper-)/.test(e.action);

export const rateLimited = (log: AgentLogEntry[], now: number, limit = RATE_LIMIT_PER_HOUR) =>
  log.filter((e) => e.at > now - HOUR && e.at <= now && isSpendEntry(e)).length >= limit;

/** When payments we can't confirm are using up today's cap, say so: the owner can look them up. */
const unconfirmedPart = (log: AgentLogEntry[], now: number) => {
  const usd = spentToday(log.filter(isUnconfirmed), now);
  return usd > 0 ? `; $${usd.toFixed(2)} of today's is not confirmed yet, see \`bwalletx unconfirmed\`` : '';
};

export type GateInput = {
  account: AccountConfig | null;
  stopAll: boolean;
  log: AgentLogEntry[];
  loaded: Loaded | null;
  book: PaperBook;
  action: ActionRequest;
  extra?: Omit<RuleState, 'spentTodayUsd' | 'spentTotalUsd'>;
  now: number;
  /** false when the live strategy in force is not the one the owner signed (owner.ts liveApproved). Default true (pure tests). */
  liveApproved?: boolean;
};
export type GateResult =
  | { ok: true; paper: boolean; book?: PaperBook; logEntry?: AgentLogEntry }
  | { ok: false; reason: string; rule?: string; logEntry: AgentLogEntry };

/** Pure decision. `book` (paper) and `logEntry` are what the caller persists. */
export const evaluateGate = ({ account, stopAll, log, loaded, book, action: a, extra = {}, now, liveApproved: liveOk = true }: GateInput): GateResult => {
  const refuse = (reason: string, rule?: string): GateResult => ({
    ok: false,
    reason,
    rule,
    logEntry: { at: now, action: 'refused', detail: `Refused ${a.kind} ${a.token}: ${reason}`, usd: 0, ...(rule && { rule }) },
  });
  const paper = loaded?.mode === 'paper';
  const acct = spendAllowed(
    account ? { identityAddress: account.identityAddress, labels: [], stopped: account.stopped, dailyCapUsd: account.dailyCapUsd, createdAt: account.importedAt } : null,
    stopAll,
    log,
    paper ? 0 : a.usd,
    now,
  );
  if (!acct.ok) return refuse(acct.reason.startsWith('Over today') ? acct.reason + unconfirmedPart(log, now) : acct.reason, acct.reason.startsWith('Over today') ? 'dailyCap' : 'stop');
  // A live strategy file the owner did not sign with the PIN (hand-edited, or loaded live before 0.6.0).
  if (!loaded && !liveOk)
    return refuse('The live strategy the owner approved is not loaded any more. Load it again (`bwalletx strategy load <file> --live`) or drop it (`bwalletx strategy unload`); both take the owner PIN', 'owner');
  if (!paper && !liveOk) return refuse('Live strategy not approved with the owner PIN (run `bwalletx strategy load <file> --live` in your own terminal)', 'owner');
  // Bigger spends wait for the owner (bAgents approvals). Paper fills never need it.
  const limit = account?.approveAboveUsd;
  if (!paper && limit != null && a.usd > limit) return refuse(`Needs owner approval: over $${limit} per action`, 'approval');
  // Per-account override: a number sets the limit, 0 turns it off for that account (owner-set), unset = default.
  const rate = account?.ratePerHour ?? RATE_LIMIT_PER_HOUR;
  if (rate > 0 && rateLimited(log, now, rate)) return refuse(`Rate limit: at most ${rate} spending actions per hour`, 'rateLimit');
  if (!loaded) return { ok: true, paper: false };

  const st: RuleState = paper
    ? {
        spentTodayUsd: 0, // paper spending is tracked on the book, not per day
        spentTotalUsd: book.spentUsd,
        holding: loaded.strategy.rules.tokens.reduce((s, t) => s + (book.tokens[t.replace(/^\$/, '').toUpperCase()] ?? 0), 0),
        ...extra,
      }
    : {
        spentTodayUsd: spentSince(log, Math.max(dayStart(now), loaded.loadedAt)),
        spentTotalUsd: spentSince(log, loaded.loadedAt),
        startValueUsd: loaded.startValueUsd,
        ...extra,
      };
  const r = checkRules(loaded.strategy.rules, a, st);
  if (!r.ok) return refuse(r.reason, r.rule);
  if (!paper) return { ok: true, paper: false };

  const f = paperFill(book, a);
  if (!f.ok) return refuse(f.reason, 'paper');
  const what = a.amount ? `${+a.amount.toFixed(6)} ${a.ticker ?? a.token}` : (a.ticker ?? a.token);
  return {
    ok: true,
    paper: true,
    book: f.book,
    logEntry: {
      at: now,
      action: `paper-${a.kind}`,
      detail: `Paper ${a.kind} ${what}${a.usd ? ` for $${a.usd.toFixed(2)}` : ''}${a.priceUsd ? ` @ $${a.priceUsd}` : ''}${a.to ? ` to ${a.to}` : ''}`,
      usd: 0,
      rule: loaded.strategy.name,
    },
  };
};

/**
 * An agent (MCP) listing has no dollar cost to cap, so caps and approve-above never see it: a 1-sat listing of a
 * valuable item would pass. An agent may list only under a loaded strategy that allows "list" and sets a lowest
 * price (sellAboveUsd); the gate then checks the price (and, live, that the owner signed the strategy).
 */
export const agentListRefusal = (loaded: Loaded | null): string | null => {
  const yourself = 'list it yourself in your own terminal (bwalletx list <outpoint> --price <sats>)';
  if (!loaded) return `An agent can list only under a loaded strategy that allows "list" and sets sellAboveUsd; ${yourself}`;
  if (!loaded.strategy.rules.actions.includes('list')) return `"list" isn't allowed by this strategy; ${yourself}`;
  if (loaded.strategy.rules.sellAboveUsd === undefined) return `This strategy sets no lowest price (sellAboveUsd); ${yourself}`;
  return null;
};
export const agentListCheck = (name: string) => agentListRefusal(getLoaded(name));

/**
 * Gate against stored state for an account; persists the log entry and paper book.
 * The account's limits are the EFFECTIVE ones: the tighter of the owner-signed ceiling and config.json, so a hand
 * edit to config.json can't loosen anything (owner.ts). Approve-above is part of that and is never skipped here:
 * there is no code path where the owner PIN approves a spend; the PIN only signs settings.
 */
export const gateAction = (name: string, action: ActionRequest, extra: GateInput['extra'] = {}, now = Date.now()) => {
  const st = readOwnerState();
  let account: AccountConfig | null = null;
  try {
    const a = resolveAccount(name);
    account = { ...a, ...effectiveAccount(a, st) };
  } catch {
    account = null;
  }
  // Strict: a strategy file that is there but can't be read refuses the spend instead of reading as "no strategy".
  const loaded = getLoadedStrict(name);
  const res = evaluateGate({ account, stopAll: allStopped(), log: readLog(name), loaded, book: getPaper(name), action, extra, now, liveApproved: liveApproved(st, name, loaded) });
  if (res.ok && res.book) setPaper(name, res.book);
  if (res.logEntry) appendLog(name, res.logEntry);
  return res;
};

/** A spend refused at the last moment, just before it would have been broadcast. Nothing was sent. */
export class StoppedBeforeSending extends Error {
  name = 'StoppedBeforeSending';
  constructor(
    message: string,
    readonly rule: string,
  ) {
    super(message);
  }
}

/**
 * Why nothing may be sent right now, or null: STOP (the file, or owner settings that say so or don't verify), or
 * `name`'s own stopped flag. Read from disk each time; anything that can't be read counts as stopped.
 */
export const sendsStopped = (name?: string): string | null => {
  try {
    if (allStopped()) return 'all agents are stopped';
    if (name === undefined) return null;
    const a = resolveAccount(name);
    return effectiveAccount(a, readOwnerState()).stopped ? 'this agent account is stopped' : null;
  } catch (e) {
    return `could not read the stop switch or the account (${e instanceof Error ? e.message : String(e)})`;
  }
};

/**
 * The stop check at the very last step of EVERY way money can leave, gated spend or not. The functions that reach the
 * network or the phone call it themselves (wallet.ts broadcast and notifyP2p, repair.ts, brc100.ts guardSends and
 * relayToArc, paired.ts PhoneSession.call, mint.ts), so a command that forgets to check still sends nothing.
 * It checks STOP only: caps and approvals belong to the spend itself (gateAction, preBroadcastCheck).
 */
export const assertMaySend = (what: string, name?: string): void => {
  const why = sendsStopped(name);
  if (why) throw new StoppedBeforeSending(`Stopped before sending: ${what} was not sent: ${why} (bwalletx resume)`, 'stop');
};

/**
 * The last check before anything leaves the machine (a broadcast, a payee host, a toolbox createAction that sends).
 * gateAction runs once at the start of a spend; between it and the broadcast the key is unlocked, a paymail
 * resolved, a tx built and maybe a confirm prompt answered, which can take a while. This re-reads, from disk:
 *   kill switch (STOP / owner settings) → the account's stopped flag → daily cap → approve-above → rate limit,
 * for `usd`, the amount about to go out. Throws StoppedBeforeSending ("Stopped before sending: …") when any says
 * no or can't be read. A stop (or state that can't be read) is logged as `stop-effective`, a limit as `refused`.
 *
 * `usd` is the WHOLE amount of this spend. Every caller runs this before this spend's own log entry is written
 * (spends are logged after they are sent, and gateAction logs only refusals), so the log holds only earlier spends
 * and nothing is counted twice. A payment already on record (spend.ts) passes its txid as `own` to leave itself out.
 */
export const preBroadcastCheck = (name: string, usd: number, what = 'this spend', now = Date.now(), own?: string): void => {
  const refuse = (reason: string, rule: string): never => {
    const detail = `Stopped before sending: ${what}${usd > 0 ? ` ($${usd.toFixed(2)})` : ''} was not broadcast: ${reason}`;
    try {
      appendLog(name, { at: now, action: rule === 'stop' ? 'stop-effective' : 'refused', detail, usd: 0, rule });
    } catch {
      /* the refusal stands even if the log can't be written */
    }
    throw new StoppedBeforeSending(detail, rule);
  };
  let stopAll = true;
  let account: AccountConfig;
  let log: AgentLogEntry[];
  try {
    stopAll = allStopped();
    const st = readOwnerState();
    const a = resolveAccount(name);
    account = { ...a, ...effectiveAccount(a, st) };
    log = readLog(name).filter((e) => own === undefined || e.txid !== own);
  } catch (e) {
    return refuse(`could not read the stop switch, the account or its log (${e instanceof Error ? e.message : String(e)})`, 'stop');
  }
  if (stopAll) return refuse('all agents are stopped', 'stop');
  if (account.stopped) return refuse('this agent account is stopped', 'stop');
  if (account.dailyCapUsd !== null) {
    const left = account.dailyCapUsd - spentToday(log, now);
    if (usd > left + 1e-9) return refuse(`over today's cap ($${Math.max(0, left).toFixed(2)} left of $${account.dailyCapUsd}${unconfirmedPart(log, now)})`, 'dailyCap');
  }
  const limit = account.approveAboveUsd;
  if (limit != null && usd > limit + 1e-9) return refuse(`needs owner approval: over $${limit} per action`, 'approval');
  const rate = account.ratePerHour ?? RATE_LIMIT_PER_HOUR;
  if (rate > 0 && rateLimited(log, now, rate)) return refuse(`rate limit: at most ${rate} spending actions per hour`, 'rateLimit');
};
