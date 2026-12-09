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
| `reachable_invariant` | From `initialize`, any sequence of buys and sells keeps `vs ≤ N` and `vu + vs ≥ 2·N`. |

With the two accounting lines, this is the CLAUDE.md invariant
`market_reserve = vu + vs − 2N ≥ 0`: every premium paid and not yet returned, never negative.

Mutation-checked: capping removed from the sell fee, or a sale paying one unit more than the
curve, each break the build.

## What is NOT true (and is proved not to be)

`small_buy_reverts`: buy 2 USDC, sell 1.979996 SOLA back, then a 0.5 USDC buy **reverts** with
`Overflow`. Rounding `new_vs` down hands the buyer one unit more SOLA than USDC, and the
`net − sola_out` check refuses it. No value moves and the floor holds; the cost is that buys
below roughly √K base units (≈ 1 USDC) can revert while the price sits within a rounding unit
of the floor. Severity: low (liveness of dust buys), not a funds issue.

## What this does not cover

* **The model is written by hand.** Nothing proves the Lean functions equal the Rust ones; they
  were transcribed line for line (`SoladromeFloor/Model.lean` says how each Rust construct maps).
  CI pins the source the model was read against:

  MODELLED_MATH_RS_SHA256=76dcfe4345cb786d80c882663f9db73dd4a6153cb944f5f4e71772b34b7790a5

  When `math.rs` changes, the `lean-floor` job fails until someone re-reads the model against
  it and updates this hash.
* **Only the math.** Vault transfers, Anchor account checks, the pause path, `exercise_o_sola`,
  borrow and the allocations live in the instructions; the bankrun suites and the floor fuzz
  cover them.
* Not an audit.
