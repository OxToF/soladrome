# Lean proofs of the floor

Lean 4 (core only, no Mathlib) proofs about the bonding curve in
`programs/soladrome/src/math.rs`: `curve_buy`, `curve_sell` and the market-reserve invariant.

```bash
cd formal/floor
lake build                 # kernel-checks every theorem (≈ 10 s)
lake env lean Axioms.lean  # lists the axioms each theorem rests on: no sorryAx
```

Toolchain: `lean-toolchain` pins Lean 4.36.0; `elan` installs it on first `lake build`.

## What is proved

For **every** input (any `vu`, `vs`, amount, fee), in `SoladromeFloor/Floor.lean`:

| Theorem | Statement |
|---|---|
| `buy_accounting` | A buy that succeeds splits the USDC exactly into fee + floor + premium; the buyer never gets a SOLA for less than 1 USDC; `vu + vs` rises by exactly the premium. |
| `sell_accounting` | A sale that succeeds pays 1 USDC per SOLA from the floor vault; seller share + fee equal the premium the curve releases (the fee never touches the floor); `vu + vs` falls by exactly that premium; `vs` never goes above its start. |
| `sell_never_overdraws` | A sale never takes `vu + vs` below `2·N`: it never asks the market reserve for more premium than was paid in (the curve-price case is AM-GM on `⌈K/vs⌉·vs ≥ N²`). |
| `buy_not_refused_by_floor` | Once the curve quotes a price and the reserves fit in `u64`, the floor check never refuses the purchase. |
| `reachable_invariant` | From `initialize`, any sequence of buys and sells keeps `vs ≤ N` and `vu + vs ≥ 2·N`. |

With the two accounting lines, this is the CLAUDE.md invariant
`market_reserve = vu + vs − 2N ≥ 0`: every premium paid and not yet returned, never negative.

Mutation-checked: capping removed from the sell fee, or a sale paying one unit more than the
curve, each break the build.

## Found by the proofs, and fixed

Writing `buy_accounting` against the original code turned up a trace (buy 2 USDC, sell
1.979996 SOLA back, buy 0.5 USDC) where the last purchase **reverted** with `Overflow`:
rounding `new_vs` down quoted the buyer one SOLA unit more than the USDC entering the curve,
and the `net − sola_out` check refused it. Buys below roughly 1 USDC could revert while the
price sat within a rounding unit of the floor. No value moved and the floor held (low,
liveness only).

Fixed in `curve_buy` by capping `sola_out` at `net`: the buyer gets exactly the floor price,
premium 0, the mirror of the lift at the bottom of `curve_sell`. Proved:
`buy_not_refused_by_floor` (the floor check never refuses a buy) and `small_buy_goes_through`
(the same trace now settles). Rust regression tests in `math.rs`:
`a_small_buy_just_above_the_floor_goes_through_at_the_floor_price`,
`no_buy_is_refused_near_the_floor_and_none_pays_below_it`.

## What this does not cover

* **The model is written by hand.** Nothing proves the Lean functions equal the Rust ones; they
  were transcribed line for line (`SoladromeFloor/Model.lean` says how each Rust construct maps).
  CI pins the source the model was read against:

  MODELLED_MATH_RS_SHA256=51dbc10aee012d3d9bcdf36e1257b4b45ce7815bea1ffc18afae0a974be91e23

  When `math.rs` changes, the `lean-floor` job fails until someone re-reads the model against
  it and updates this hash.
* **Only the math.** Vault transfers, Anchor account checks, the pause path, `exercise_o_sola`,
  borrow and the allocations live in the instructions; the bankrun suites and the floor fuzz
  cover them.
* Not an audit.
