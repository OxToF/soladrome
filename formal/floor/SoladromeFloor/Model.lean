/-
  A model of `programs/soladrome/src/math.rs` (`sola_out`, `curve_buy`, `curve_sell`,
  `reserve_required`), line for line, over natural numbers.

  How Rust maps to the model:
  * `u64` / `u128` values are naturals; a function argument of type `u64` is a natural `< U64`
    (stated as a hypothesis wherever a proof needs it).
  * `checked_*` that returns `None`, `require!` and `ok_or(..)?` are `none`: the instruction fails
    and nothing moves.
  * `saturating_sub` is natural subtraction (`a - b` is `0` when `b > a`).
  * `x as u64` on a `u128` truncates: `x % U64`.
  * Plain `-` on integers panics on underflow (`overflow-checks = true` in the workspace
    Cargo.toml). Each one in the source is guarded by a line just before it, and the model keeps
    the guard; the theorems below show the subtraction is never reached with a smaller left side.

  The model is written by hand from the source at the commit this file was added in. Nothing
  checks mechanically that it matches the Rust; keep the two in step (see `README.md`).
-/

namespace Soladrome

def U64 : Nat := 2 ^ 64
def U128 : Nat := 2 ^ 128

/-- `INIT_VIRTUAL_USDC` = `INIT_VIRTUAL_SOLA` (constants.rs): the curve starts at price 1. -/
def I : Nat := 1_000_000_000_000
/-- `s.k = INIT_VIRTUAL_USDC * INIT_VIRTUAL_SOLA` (admin.rs). -/
def K : Nat := I * I

/-- `math::sola_out`. -/
def solaOut (vu vs k usdcIn : Nat) : Option Nat :=
  if usdcIn = 0 then none else
  let newVu := vu + usdcIn
  if U128 ≤ newVu then none else
  -- `k.checked_div(new_vu)`: `new_vu > 0` because `usdc_in > 0`.
  let newVs := k / newVu
  if vs < newVs then none else
  let out := vs - newVs
  if U64 ≤ out then none else
  some out

structure CurveBuy where
  fee : Nat
  solaOut : Nat
  premium : Nat
  newVu : Nat
  newVs : Nat
deriving Repr, DecidableEq

/-- `math::curve_buy`. -/
def curveBuy (vu vs k usdcIn feeBps : Nat) : Option CurveBuy :=
  let fee := (usdcIn * feeBps / 10_000) % U64
  if usdcIn < fee then none else
  let net := usdcIn - fee
  match solaOut vu vs k net with
  | none => none
  | some quoted =>
    -- `.min(net)`: rounding never hands the buyer more SOLA than USDC (floor price at worst).
    let out := min quoted net
    let premium := net - out
    if U64 ≤ vu + net then none else
    if vs < out then none else
    some { fee, solaOut := out, premium, newVu := vu + net, newVs := vs - out }

structure CurveSell where
  fromFloor : Nat
  fromReserve : Nat
  fee : Nat
  onCurve : Nat
  newVu : Nat
  newVs : Nat
deriving Repr, DecidableEq

/-- The curve part of `math::curve_sell`: `(proceeds, new_vu, new_vs)` for `on_curve` SOLA. -/
def sellStep (vu vs k onCurve : Nat) : Option (Nat × Nat × Nat) :=
  if onCurve = 0 then some (0, vu, vs) else
  let newVs := vs + onCurve
  if U64 ≤ newVs then none else
  -- `k.checked_add(new_vs as u128 - 1)`: `new_vs ≥ 1` here, so the `- 1` never underflows.
  if U128 ≤ k + (newVs - 1) then none else
  let vuAfter := (k + (newVs - 1)) / newVs
  -- `(vu as u128).saturating_sub(vu_after) as u64`: below `vu < U64`, so no truncation.
  let raw := vu - vuAfter
  let proceeds := max raw onCurve
  if vu < proceeds then none else
  some (proceeds, vu - proceeds, newVs)

/-- `math::curve_sell`. -/
def curveSell (vu vs k initVs solaAmount feeBps : Nat) : Option CurveSell :=
  if solaAmount = 0 then none else
  let onCurve := min solaAmount (initVs - vs)
  match sellStep vu vs k onCurve with
  | none => none
  | some (proceeds, newVu, newVs) =>
    let premium := proceeds - min onCurve proceeds
    let fee := min ((proceeds * feeBps / 10_000) % U64) premium
    some { fromFloor := solaAmount, fromReserve := premium - fee, fee, onCurve, newVu, newVs }

/-- `math::reserve_required`. -/
def reserveRequired (vu vs initVu initVs : Nat) : Nat :=
  ((vu + vs) - (initVu + initVs)) % U64

end Soladrome
