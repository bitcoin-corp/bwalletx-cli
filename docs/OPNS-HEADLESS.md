# OpNS headless batch minting: owner runbook

Mint every name in your lists in the background from **one** agent account: no browser, no Resume button.
The agent account is your own sub-account. Its keys stay on your Mac (encrypted key file, decrypted into
memory only while the CLI runs). No bWalletX server ever holds your money or your names.

What happens to each name (alphabetical order, so `b0as` is mined before `b0ase` and its characters are reused):

| List | Minted to | Listed for sale? |
| --- | --- | --- |
| `--vault opns-KEEP.txt`, `--gift opns-GIFT.txt` | straight to your ordinals address (`--to`) | never |
| every other list | the agent account | yes, OrdLock v2: 5+ chars **$1**, 4 chars **$5**, 3 chars **$15** (USD → sats at the live rate when listed) |

Each name is re-checked right before it is mined: taken by someone else → skipped. Every transaction runs the
OpNS covenant locally (the same script check a node does) before it is broadcast; if that or the wallet fails, the
run stops and nothing bad is sent.

## 1. Create and fund the agent account (once)

1. bWalletX Desktop › account menu › **Add agent account** (name it `opns`). Set its budget.
2. Settings › Agents › `opns` › **Export key file** (Connect CLI & MCP). Pick a passphrase. Save `opns.key.json`.
3. On the Mac:
   ```sh
   bwalletx key import ~/Downloads/opns.key.json     # asks for the passphrase
   bwalletx brc100 addresses -a opns                  # the first line is the pay address
   ```
4. From your main wallet, **send 0.72 BSV to that pay address** (a normal send to an address). The minter moves
   it into the account's own BRC-100 wallet when it starts (`bwalletx brc100 fund -a opns` does the same by hand).

0.72 BSV covers all current lists with ~5% margin: ~34,200 characters to mine × ~1,881 sats (≈ 0.643 BSV) plus
~22,650 listings × 200 sats (≈ 0.045 BSV). Anything left over comes back with `sweep`.

## 2. Start it

```sh
cd ~/Desktop
export BWALLETX_PASSPHRASE='your-passphrase-here'   # unattended: no prompt
caffeinate -i bwalletx opns mint -a opns \
  opns-1000-names.txt opns-3letter-tranche-*.txt opns-more-tranche-*.txt \
  --vault opns-KEEP.txt --gift opns-GIFT.txt \
  --to <your ordinals address> --to-pay <your BSV address> \
  --budget 72000000
```

- `--to`: your main wallet's ordinals address. KEEP and GIFT names are locked straight to it.
- `--to-pay` (optional): sale proceeds pay straight to this address. Leave it out to collect them in the agent account.
- `--budget`: the most this job may spend, in sats. The run stops cleanly before a name that would go over it.
- `caffeinate -i` keeps the Mac awake. Proof of work uses all cores but one (`--threads N` to change).
- The live line shows names done, listed, sent to you, taken, sats spent and the ETA.

## 3. Watch, stop, resume

```sh
bwalletx opns status -a opns          # from another terminal, any time
open ~/.bwalletx/opns-batch-opns.html # progress page (refreshes every 30 s) with every txid
```

- **Stop**: Ctrl-C once. The current name is left pending and everything is saved
  (`~/.bwalletx/opns-batch-opns.json`). Ctrl-C twice quits at once; that is safe too.
- **Resume**: run the same command again. It continues exactly where it stopped; characters already mined are
  reused (`~/.bwalletx/opns-tree-opns.json`) and no name is ever mined twice. Add new lists to the same command
  any time: new names are merged in.
- **Out of budget / low balance**: send more BSV to the pay address, then rerun with a higher `--budget`.
- **Emergency stop**: `bwalletx stop` (kill switch for every account), `bwalletx resume` to allow spending again.
- **It stopped with an error**: the message says which name. Rerun to retry; a failed listing never stops minting
  and is retried at the end of each run.
- **"merged Beef failed validation"**: a block reorg left the wallet holding merkle proofs from the losing block
  (16 Oct 2026: height 971225). Each run now checks the wallet's proofs against the chain before mining
  (`proof check: …` line) and replaces stale ones; the same error mid-run triggers one repair and a retry. If it
  still stops, the replacement proofs weren't available yet: rerun in about 30 minutes. Nothing is broadcast.

- **Another miner spent a node we built on ("still catching up" for ever)**: two miners can mint on the same
  name-tree node at once; only one wins (12 Dec 2026: our "wap" lost the "wa" node to someone's "waehj" and the run
  waited for hours). The miner now spots this at once: it drops our dead mint (and anything built on it), re-queues
  its names, and rebuilds on the live node. A name that is lost more than `--max-lost-races <n>` times (default 3)
  is given up with a clear log line and the run moves on. Names the other miner took are marked skipped.
  The wallet gets back the coins the dead mint held (it is marked failed; its outputs are never spent).
- **Clear a stuck run from an older version**: `bwalletx opns repair -a opns` (`--dry-run` first to see what it
  finds). It checks every cached mint against WhatsOnChain, drops the ones that lost their race, re-queues their
  names, clears the wait and frees the wallet coins. It only drops a mint WhatsOnChain has never seen and whose
  parent node is held by another tx; anything unclear is left alone. Names taken back are written to
  `opns-ours.txt` as `!name` lines.

## 4. Sweep (whenever you want)

```sh
bwalletx opns sweep -a opns --to <your ordinals address> --to-pay <your BSV address>
```

Cancels unsold listings, sends every name still in the agent account to `--to`, then sends the remaining sats to
`--to-pay` (or `--to`). `--keep-listed` leaves listed names on sale; `--names-only` leaves the sats.

## 5. Relist at the current tier prices

Listings keep the price they were made at. After a tier change ($10 for 5+ characters, $50 for 4, $100 for 3,
$500 for 1–2), move old listings to the new price:

```sh
bwalletx opns relist -a opns --all --dry-run          # counts by length, old → new prices; builds nothing
bwalletx opns relist -a opns --all --min-len 5 --max-len 5 --dry-run
bwalletx opns relist -a opns --all                    # cancel + list again, one name at a time
bwalletx opns relist -a opns --file names.txt         # only these names
```

- Each name is cancelled, then listed again with the same call the batch uses (to the batch's pay address). It is
  off sale for the few seconds in between, and costs two small network fees.
- A listing priced above its tier counts as a premium/offer price and is kept, unless `--file` names it.
- Listings within 2% of the tier price are left alone (the BSV rate moves).
- Every cancel and listing goes through the gate as a $0 list action: the kill switch (`bwalletx stop`) and the
  rate limit stop the run. `--every <seconds>` paces it (default 3).
- Resumable: progress is in `~/.bwalletx/opns-relist-<account>.json`; run the same command again to carry on. A
  name cancelled but not yet listed again (the wallet had not seen the returned output) is listed on the next run.

### Fast mode (`--fast`, one tx per name)

```sh
bwalletx opns relist -a opns --fast --file 5names.txt --dry-run   # plan
bwalletx opns relist -a opns --fast --file 5names.txt             # recommended first live test
bwalletx opns relist -a opns --all --fast                         # then everything
bwalletx opns relist -a opns --all --fast --batch 10              # optional: 10 names per tx
```

- One transaction per name: the old OrdLock v2 listing is spent through its cancel (owner) branch and the new
  listing of the same ordinal is created in the same tx, at the tier price, paid to the **same address** the old
  listing paid (falls back to the batch pay address only if the old payout is not a plain P2PKH). Fee and change
  come from the wallet. No waiting for a returned output, one fee instead of two, and the name is never unlisted.
- The new output is filed exactly like `sellOpns` files a listing (basket `opns`, tags `opns`/origin/type/
  `ordlock2`/`price:<sats>`, a fresh `id:` tag, customInstructions keyed by the spent listing outpoint), so
  `opns status`, the store inventory and later relists see it as a normal listing.
- `--batch N` (1–25, default 1) puts N names in one tx (input i → output i). If any one fails the whole tx fails
  and those names stay on their old listing; rerun to retry. Start with `--batch 1`.
- Gate, kill switch, 2% tolerance, premium rule, `--dry-run` and the progress file work as above (each name's
  relist txid is recorded; batch names share a txid). `--every` defaults to 0.5 s in fast mode.
- Only OrdLock v2 listings (everything `sellOpns` made); an older v1 listing fails with a hint to run without `--fast`.

`opns unlist` and `opns sweep` now page through every OpNS output (the wallet can hold more than 10,000), and after
a cancel they wait up to 30 s for the returned output. If it still has not shown up the result is
`unlisted (send pending)`; run `bwalletx opns send <to> <name>` later to finish.

## Time

Measured on this Mac (Apple M4, 10 cores): **9.3 MH/s with 9 threads** (`bwalletx opns bench`), so proof of work is
about **0.5 s per character** on average (2^22 hashes). Signing and broadcasting a ~19 kB mint and the indexer
checks add roughly 2–3 s per character, and a listing about 2 s. Rough estimates:

| Tranche | Names | Characters | Time |
| --- | --- | --- | --- |
| `opns-3letter-tranche-NN` | 1,000 | ~1,000 | ~1.5 h |
| `opns-more-tranche-NN` | 1,000 | ~3,000–3,600 | ~3–3.5 h |
| `opns-1000-names` | 1,000 | ~2,800 | ~3 h |
| KEEP + GIFT not in other lists | ~150 free | ~650 | ~0.5 h |
| **all lists** | ~23,000 | ~34,200 | **~40 h** |

`bwalletx opns status` replaces these guesses with the real seconds per character after the first names.
