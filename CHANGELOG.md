# Changelog

## Unreleased

- **`serve`: a sign-in is signed only over its whole standard text**, for exactly the site asking: scheme, host and port.
  Linking a partner service follows the same rule. `localhost`, `127.0.0.1` and other ports are different sites.
- **`serve`: a sign-in needs the `Origin` header** a browser sends. A program that sent only `Originator` could sign in
  before; it can't now.

## 0.11.0

- **Stop holds everything that can send.** `repair`, `brc100 fund`, mints on a paired phone and an account's own stop
  flag are covered too: one check sits at the last step of every sending path. While stopped, `repair` still tidies the
  wallet's records but leaves queued payments queued.
- **`serve`: a site works with its own records only.** `listOutputs` and `listActions` return what that site made itself
  through serve; it can remove only its own outputs; the wallet's own baskets and labels are refused, and so is adding
  or removing anything while stopped. With `--allow-token-transfers` a site can still read the token baskets.
- **`serve`: tokens and collectibles count in every basket.** A site can't name one as an input without
  `--allow-token-transfers`, and with it their value in sats counts toward the caps.
- **`serve`: protocols that belong to one bWalletX site are refused to the others**, as in the app.
- **Store purchases** need a BSV price of our own to check the quote with, and a payment that was sent counts toward the
  daily cap even if the Store refuses the claim.
- **A live strategy is unloaded or replaced only with the owner PIN.** If its file is missing, spending is refused until
  the owner loads or unloads it. If you unloaded a live strategy with an earlier version, run
  `bwalletx strategy unload` once.
- **`record on`**: changing whose key records are sealed to needs the owner PIN.
- **MCP mints** refuse hard links and send only the file that was checked.
- **Paymail**: only https hosts on public addresses are contacted.
- **A payment counts toward the caps from before it is sent**, in every command that pays, `serve` and phone payments
  included. It is taken off only when it is certain that nothing went out, so a crash or a lost answer never hides one.
  New command `bwalletx unconfirmed` lists payments that may or may not have gone out, looks each one up on the network
  and says what to do; `--not-sent <id>` (owner PIN) takes one off. The activity log has a line before and a line after
  each payment.
- **Coins held by a payment that was never sent** (bwalletx was stopped half way) are listed by `bwalletx unconfirmed` too.
  `--release <id>` (owner PIN) gives them back at once; a reservation that has run out is cleared when the wallet opens.
- **A mint the phone never answered is not asked for again.** The next run stops and asks; look on the phone, then add
  `--already-minted` (skip it) or `--not-minted` (mint it).
- **Paired phones**: only an answer that proves nothing was paid gives the amount back; a plain "not enough money" does.
- **Two processes starting right after a crash** can no longer both take the account's spend lock.
- A strategy file that can't be read can be unloaded, and a damaged line in the activity log no longer stops spending.
- The list of protocols the wallet keeps for itself is up to date with the app.
- Updated the outside packages with known problems (`ws`, `zod` and the ones behind them). Nothing else changed.

## 0.10.0

Security release. Please update, above all if agents spend from your accounts or you run `serve`.

- **Stop means stop.** The kill switch, the account's stop flag, daily cap, approve-above and rate limit are checked
  again right before anything is sent, in every command that spends, in `serve` and in Store purchases. If the stop
  file, the activity log or a strategy can't be read, the spend is refused. While stopped, nothing queued goes out.
- **`serve` is stricter about what a site may ask for.** Sites can't use the wallet's own key names, in any mode, and
  payment (BRC-29) and level-0 keys sign less for them.
- **Agents list for sale only under a strategy with a lowest price** (`sellAboveUsd`), and only when there is a BSV
  price to check it against. Listings you make yourself in the terminal are unchanged.
- **The `opns` commands and the PC name miner are no longer part of this package.** `bwalletx sync` is unchanged
  (it now lives in `src/walletSync.ts`), and `list` / `unlist` still handle OpNS names like any other ordinal. The
  publish check refuses any build that would ship name-mining code.

## 0.9.0

- **`bwalletx compute`: sell your computer's spare time on bComputeX.** `bwalletx compute start` pairs this machine
  with your bWalletX account on [bcomputex.com](https://bcomputex.com) (enter the code it prints), then answers chat
  prompts through your own Ollama, only for models on the bComputeX list that you pulled yourself. Each job is paid
  before it runs, straight to your $handle; the worker holds a machine token, never a wallet key, and opens no ports.
  Jobs are prompts, never code. `compute status | stop | forget`. The machine that runs a job can read it, so the
  site tells buyers not to send anything private.

## 0.8.0

- **bRecordX records Cursor and the OpenAI Codex CLI too.** `bwalletx record on --to <key> --for claude,cursor,codex`
  (or `--all` for every one found on this machine; no `--for` still means Claude Code). Cursor through
  `~/.cursor/hooks.json` (`beforeSubmitPrompt` + `afterAgentResponse`), Codex through `$CODEX_HOME/hooks.json`
  (`UserPromptSubmit` + `Stop`; trust them once in Codex's `/hooks`). Same scrubbing, sealing, folder and pause.
  `record off` removes ours from every tool (`--for` picks some) and puts each file back as it was; `record status`
  lists the tools recording.

## 0.7.0

- **bRecordX: record every Claude Code turn, sealed to your bWalletX key.** `bwalletx record on --to <identity key>`
  adds a Claude Code Stop hook; each turn (what you asked, what it answered) is scrubbed of secrets and sealed to your
  identity key with a one-time key, so the recorder never holds your private key. Records stay in
  `~/.bwalletx/records`; open them on brecordx.com. `record pause | resume | status | off`.
- **Security (H-1): `serve` signs a "Sign in with bWalletX" message only for the site asking.** With several sites
  allowed, one could get a sign-in signature over another's challenge. The text must have an `Origin:` line that is
  exactly the requesting origin and name no other; hashes and unreadable text are refused.
- **Breaking: BRC-103 logins through `serve` need `--login-key <server identity key>`.** Without it one allowed site
  could get a login for any server. A refusal prints the key that was asked for.
- **`serve` refuses plain `http://` sites** other than this machine.

## 0.6.4

### Pairing (needed before 30 Nov 2026)

- **Pairing sends relay claims.** `bwalletx login` opens its channel with a site claim and the digest of the QR-bound
  wallet claim, and every connect sends the saved claim (pairings saved before this get one on their next connect).
  From 30 Nov 2026 the pairing relay refuses a CLI that sends no claim, so paired CLIs need this version. With a phone
  on wallet claim v2 the pairing re-binds the phone's role on every connect with a claim only the phone and the CLI can
  compute; an older pairing upgrades the next time the phone names its claim.
- **You confirm the pairing code.** A pairing finishes only after the phone's Pair and a yes to "Does your phone show
  the code …?" in your terminal. `bwalletx login` needs a terminal for that.
- **A smaller terminal QR** (a compact pairing code; `--full-qr` for bWalletX older than 5.2.56), `--qr solid` for
  terminals that space lines apart, and `--open-qr` to open it as an image.
- **New: `bwalletx ping`** checks a paired account: is the pairing service reachable, is the phone connected, does it
  answer?

## 0.6.3

### OpNS miner

- **No more endless "still catching up" on names below one of our own nodes.** When a mint spends a node that an
  earlier mint of ours created, the wallet uses its own stored copy of that output. Some of those copies were marked
  unspendable although nothing spent them (and, for a mint the wallet wrongly recorded as failed, had no script it
  could read). The wallet refused the input, the miner took that for a double spend, marked the node spent, and the
  name waited for confirmations that were never coming: every "he…" name looped from 26 Oct to 24 Nov 2026, about
  200 failed mints of ~30 minutes of work each.
  - On that refusal the miner asks WhatsOnChain whether the node is unspent. If it is, it repairs the stored row from
    the node transaction it already loaded (spendable, and the script and satoshis only when the wallet can't produce
    them; a mint the wallet wrongly recorded as failed is un-failed the way `bwalletx repair` does it) and retries the
    same mint once, without redoing the proof of work. If the chain says spent, it is handled as the double spend it
    is.
  - A txid in an error message no longer reads as an HTTP 429/50x, so such a name isn't retried as a network error.
  - If the row can't be repaired (or the wallet storage isn't local), the name fails straight away with the wallet's
    real message and a pointer to `bwalletx repair`, never "catching up", and the node is not marked spent.

## 0.6.2

### Security

- security: paymail P2P outputs must match the requested amount. When `send` pays a paymail, the outputs the paymail
  host returns must add up to exactly the amount you asked to send, each must be a standard P2PKH script with a whole
  number of satoshis above 0, and there may be at most 10. Otherwise the payment is refused before anything is signed,
  with an error giving the requested and returned amounts. The script from a basic paymentDestination host gets the
  same P2PKH check.

## 0.6.1 (unreleased)

A money fix for `serve`. If an app uses noSend through `bwalletx serve`, or sites can reach your serve, upgrade.

- **`serve` no longer broadcasts a transaction built with `noSend`.** In local and shared mode serve handed every
  createAction/signAction result to ARC, including a "build only, don't send" one. An app doing a two-phase send
  (build with `noSend`, check, then `sendWith` or `abortAction`) got a broadcast it didn't ask for; if it then
  aborted, the wallet marked the action failed while the payment was on the network, so it could pay twice and
  lose the record. serve now relays only the txids the wallet itself sent or queued (its `sendWithResults`, minus
  any marked failed), never a noSend build itself. A later `createAction { options: { sendWith } }` relays exactly
  those txids, parents first. signAction follows the noSend option of its createAction when it doesn't set one.
  Paired mode never relayed and is unchanged.
- **A site can only send its own builds.** `sendWith`, `noSendChange`, `signAction` and `abortAction` are refused
  when they name a build another site made, or one serve didn't make in this session: another app's noSend build
  on the same wallet (the bWalletX app in shared mode, `bwalletx store buy` between build and claim) could
  otherwise be sent by any paired site for nothing under the caps. A build from before a serve restart can't be
  sent with `sendWith`: abort it and build again.
- **Network fees count.** In local and shared mode every build is made noSend first and priced from the signed
  tx (inputs minus outputs). The fee counts toward the per-payment cap, the session budget and the daily cap, and
  a new per-payment fee cap, `serve --max-fee-sats` (default 10,000 sats, ~100 KB of data), refuses anything
  dearer. A refused build is aborted and never leaves the machine. Then serve sends it (unless the site asked for
  noSend). A fee-only action (a 0-sat data write) is now logged as a spend, so it counts for the rate limit.
  Before, a site could spend 20,000+ sats in fees on one 200 KB data write with every USD cap at $0.
- **`getVersion` from serve now answers `bwalletx-serve-<version>`** (this release: `bwalletx-serve-0.6.1`),
  signed in or not. In paired mode it adds the phone's PIN level, `bwalletx-serve-0.6.1; pin=N;`. Older serves
  answered `bwalletx-1.0.0` before pairing and the wallet's own `wallet-brc100-1.0.0` after. A client that relies
  on noSend should refuse anything that isn't `bwalletx-serve-` 0.6.1 or later.
- **A failed send leaves nothing locked, and is never mistaken for an abort.** If sending fails after every check
  passed, serve tries once more (the wallet's commit is idempotent, so a send whose answer was lost comes back as
  a success). If it still fails, serve aborts the build and then asks the wallet's storage: only when storage has
  no record of the tx, or marks it invalid, does serve say "aborted, nothing paid" and give the budget back. (In
  action-batch mode the toolbox can report aborted:true for a batch storage already committed, which its monitor
  then sends.) Otherwise the payment counts as sent and is logged. Either way the error names the txid (`txid`,
  `aborted` in the reply), so a site can check before paying again.
- **A site can only abort its own builds** from this serve session. An unknown action may be another app's held
  build, so it is refused. After a serve restart the owner frees a leftover with the new
  `bwalletx brc100 abort <txid>` (owner PIN, own terminal).
- **`knownTxids` works again through serve.** serve builds with the full BEEF (it needs the parents to price the
  fee, and the toolbox's batch planner failed on noSend + knownTxids), then trims the reply to what the site
  declared.
- **A signAction flow counts once** toward the hourly rate limit (its fee still counts toward the daily cap).
- The account log marks a noSend build "(noSend: built, not sent)" and shows each payment's fee.
- **Paired `getVersion` answers at once** from a cached PIN level (refreshed in the background every 5 minutes;
  the first call waits at most 1 s), reads the legacy `+pN` suffix too, and never passes 30 bytes.
- **The bNamesX PC miner** no longer crashes at start (serve's version is read lazily, with a built-in
  fallback), and the compiled miner mines again: its worker path pointed outside the bundle, so every worker failed
  and the benchmark showed 0.0 MH/s (now ~7.6 MH/s on an M-series Mac).

### Known gaps (ARC nudge only)

The wallet still broadcasts in these cases; only serve's extra hand-off to ARC is skipped: a build whose BEEF
was dropped from serve's memory (over 64 MB held, oldest first); a send that failed and was retried later by the
wallet's own monitor; the parent of a tx that spends a noSend build's change without naming it in `sendWith`
(the relay sends the child alone, as Extended Format); and any ARC post that fails (errors are ignored).

## 0.6.0 (unreleased)

A safety release. If you let an AI agent use bwalletx, upgrade.

### What changes for you

- **Pairing sends relay claims.** `bwalletx login` now opens its channel with a site claim and the digest of the QR-bound wallet claim (`wc`), and every connect sends the saved site claim (pairings saved before this get one on their next connect). Before this the CLI sent no claim, so the relay would refuse it after its compatibility window ends on 30 Nov 2026. With a phone on wallet claim v2 (the hello says `wcv: 2`), the pairing saves `wv: 2` and each connect re-binds the phone's role with the session claim digest, which only the phone and the CLI can compute. A pairing that started as v1 upgrades when the phone names its session claim in a sealed `ready` (`wcv: 2`, `nc`): the CLI checks `nc` against its own derivation, saves `wv: 2` and re-binds on its next connect.
- **`login()` requires `confirmCode`.** A pairing finishes only after the phone's Pair and a yes to "does the phone show this code?"; without `confirmCode`, `login()` throws before showing a QR. `bwalletx login` always asks.
- **`buy_product` no longer calls a pending payment "Bought".** The bWalletX Store now marks a purchase paid only
  once the network has the payment, and answers 202 until then. `buy_product` reports that as `pending: true`,
  "Pending, not bought yet", after asking again for about 30 s. A 409 `payment_pending` at quote time means a payment
  is already on its way, and nothing is paid.
- **Your wallet sends Store payments itself.** As the bWalletX app now does: the Store records the payment first,
  then your account's wallet broadcasts it (with its parent transactions), then the claim. Before, the payment stayed
  unsent in your wallet while only the Store broadcast it, so its change could not be spent. A payment is released
  only when nothing was broadcast.

- **New: an owner PIN.** Anything that loosens a safety setting now needs you, at your own terminal, typing a
  separate owner PIN at a hidden prompt: raising or clearing a daily cap, rate limit or approval threshold,
  `resume`, `strategy load --live`, `key import` / `key new`, `login` / `pair`, `brc100 migrate` and starting
  `serve`. Piped input is refused, `BWALLETX_YES` no longer skips these, and the MCP server refuses them outright.
  The PIN is never read from an environment variable or an argument, and it can't be your wallet passphrase.
- **Tightening is still instant and free.** `stop`, lowering a cap, rate limit or approval threshold need no PIN,
  from anywhere. AI agents can use the new MCP tool `lower_cap` as well as `stop_all`.
- **Your limits are signed.** Caps, rate limits, approval thresholds, stop flags and the live strategy you approved
  are signed with a key that comes from your PIN. Editing the settings files by hand can no longer loosen anything:
  if they've been tampered with, everything is treated as stopped until you resume with the PIN. Deleting the STOP
  file no longer resumes anything either.
- **MCP mint only reads one folder.** MCP `mint` and `mint_manifest` only accept files inside
  `~/.bwalletx/mint-inbox` (or a folder you pass with `bwalletx mcp --mint-dir <dir>`). Files outside it (after
  following links), dotfiles and hidden folders are refused, and anything over 1 MB needs a dry run first or
  `confirm: true`. Before, a malicious prompt could have asked to publish any file on your machine.
- **MCP spending limit covers buys.** The $5-per-call MCP limit (`BWALLETX_MCP_MAX_USD`) now applies to `buy` and
  `buy_listing` as well as `send`, `buy_product` and `brc100_withdraw`.
- **`serve` never accepts `*`.** The `--allow-any-origin` option is gone: name each site with `--origin`.
- **A live `buy` never signs on a paper answer.** If the strategy file switched to paper while a live buy was
  picking a listing, the gate skipped the live checks (daily cap, approval threshold) and the buy still signed.
  It now refuses.
- Example names in the docs and code comments are now neutral.

### Upgrading from 0.5.x: set your owner PIN

Nothing is deleted. But until you set a PIN, bwalletx runs in a safe default mode: every account is held to
**$10 a day and 30 spending actions an hour**, and **live strategies are refused** (paper still works).

To set it, open your own terminal (not an AI agent's) and run:

```sh
bwalletx owner setup
```

Choose a PIN of at least 8 characters (a short passphrase is best) that is different from your wallet passphrase.
bwalletx then lists your accounts' current caps, rate limits, approval thresholds and live strategies. Answer `y`
to keep them exactly as they are, or `N` to start from the safe defaults. Check everything with
`bwalletx owner status`. Change the PIN later with `bwalletx owner change`.

If you forget the PIN, delete `~/.bwalletx/owner.json` and `~/.bwalletx/owner-settings.json` and run
`bwalletx owner setup` again: you're back to the safe defaults until you approve your settings again.

### What the PIN can't do

It stops an agent from simply running `bwalletx cap <account> off` or editing the JSON. It can't stop an agent
that has a shell, knows your PIN and fakes a terminal. And a key-file account is only as safe as its passphrase,
which sits in your MCP client's config. For real money, use a paired account (keys stay on your phone) with an
approval threshold (`bwalletx approve-above`), so bigger spends are approved on the phone, and keep key-file
accounts small.

### For maintainers

- `prepublishOnly` refuses unless the git tree is clean and HEAD is tagged `v<version>`; it then rebuilds `dist/`
  from scratch, runs the tests and scans the package for company names, private paths and key-like strings.
- The package ships only `dist/`, `README.md`, `LICENSE` and `package.json`.

## 0.5.x

- 0.5.0 (published): new accounts had no default cap, MCP had no per-call limit, `brc100_withdraw "all"` needed no
  confirmation and `serve` trusted the Origin header (including `*`). Fixed on main after 0.5.0 (a $10/day default
  cap, $5 per MCP call, `confirmAll`, an origin allowlist with pairing) and shipped in 0.6.0.
