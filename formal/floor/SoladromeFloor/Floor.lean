import SoladromeFloor.Model

/-!
# The floor, proved

What holds for **every** input, not the inputs a test happens to try:

* `buy_accounting` — a purchase that goes through splits the USDC exactly into fee + floor +
  premium, the buyer never gets a SOLA for less than 1 USDC, and the curve moves by exactly the
  premium (`vu + vs` rises by `premium`).
* `sell_accounting` — a sale that goes through pays the seller 1 USDC per SOLA from the floor
  vault, plus a premium share that never exceeds what the curve releases; the curve moves down
  by exactly that premium, and the fee comes out of the premium, never out of the floor.
* `sell_never_overdraws` — selling never takes `vu + vs` below `2 · I`, i.e. never asks the
  market reserve for more premium than was paid in. Together with the two lines above this is
  the invariant `market_reserve = vu + vs − 2 · I ≥ 0` (CLAUDE.md, "Critical invariants").
* `reachable_invariant` — from `initialize`, any sequence of buys and sells keeps
  `vs ≤ I` and `vu + vs ≥ 2 · I`.

* `buy_not_refused_by_floor` — the floor check never refuses a buy; `small_buy_goes_through`
  replays the trace that used to revert.
-/

namespace Soladrome

/-! ## Arithmetic helpers (core Lean only, no Mathlib) -/

theorem sq_ge (a d : Nat) : 4 * (a * (a + d)) ≤ (a + (a + d)) * (a + (a + d)) := by
  have e : (a + (a + d)) * (a + (a + d)) = 4 * (a * (a + d)) + d * d := by
    simp only [Nat.mul_add, Nat.add_mul, Nat.mul_comm d a]; omega
  omega

theorem four_mul_le (a b : Nat) : 4 * (a * b) ≤ (a + b) * (a + b) := by
  rcases Nat.le_total a b with h | h
  · obtain ⟨d, rfl⟩ := Nat.exists_eq_add_of_le h; exact sq_ge a d
  · obtain ⟨d, rfl⟩ := Nat.exists_eq_add_of_le h
    have := sq_ge b d; rw [Nat.mul_comm (b+d) b, Nat.add_comm (b+d) b]; exact this

/-- AM-GM over naturals: if `a · b ≥ c²` then `a + b ≥ 2c`. -/
theorem amgm (a b c : Nat) (h : c * c ≤ a * b) : 2 * c ≤ a + b := by
  apply Nat.le_of_not_lt; intro hlt
  have h2 : (a + b) * (a + b) < (2*c) * (2*c) := Nat.mul_self_lt_mul_self hlt
  have h3 := four_mul_le a b
  have : (2*c)*(2*c) = 4*(c*c) := by simp only [Nat.mul_assoc, Nat.mul_comm, Nat.mul_left_comm]
  omega

/-- `⌈k / n⌉ · n ≥ k`, written the way `curve_sell` computes the ceiling. -/
theorem ceil_div_mul_ge (k n : Nat) (hn : 0 < n) : k ≤ (k + (n - 1)) / n * n := by
  have := Nat.lt_div_mul_add (a := k + (n - 1)) hn
  omega

/-! ## Buy -/

theorem buy_accounting {vu vs k usdcIn feeBps : Nat} {r : CurveBuy}
    (h : curveBuy vu vs k usdcIn feeBps = some r) :
    r.fee + r.solaOut + r.premium = usdcIn ∧
    r.solaOut ≤ usdcIn - r.fee ∧
    r.newVu + r.newVs = vu + vs + r.premium ∧
    r.newVs ≤ vs := by
  unfold curveBuy at h
  simp only at h
  split at h
  · contradiction
  · split at h
    · contradiction
    · rename_i quoted _
      split at h
      · contradiction
      · split at h
        · contradiction
        · cases h; simp only [Nat.min_def]; split <;> omega

/-- The floor check never refuses a buy: once the curve quotes a price and the reserves fit
    in `u64`, the purchase goes through. (Before the `.min(net)` cap it did not:
    `small_buy_reverts` in git history, now `small_buy_goes_through` below.) -/
theorem buy_not_refused_by_floor {vu vs k usdcIn feeBps quoted : Nat}
    (hfee : (usdcIn * feeBps / 10_000) % U64 ≤ usdcIn)
    (hq : solaOut vu vs k (usdcIn - (usdcIn * feeBps / 10_000) % U64) = some quoted)
    (hvu : vu + (usdcIn - (usdcIn * feeBps / 10_000) % U64) < U64)
    (hvs : quoted ≤ vs) :
    (curveBuy vu vs k usdcIn feeBps).isSome := by
  unfold curveBuy
  simp only [hq]
  rw [if_neg (by omega), if_neg (by omega), if_neg (by simp only [Nat.min_def]; split <;> omega)]
  rfl

/-! ## Sell -/

theorem sellStep_spec {vu vs k on p nvu nvs : Nat}
    (hs : sellStep vu vs k on = some (p, nvu, nvs)) :
    (on = 0 ∧ p = 0 ∧ nvu = vu ∧ nvs = vs) ∨
    (0 < on ∧ nvs = vs + on ∧ p = max (vu - (k + (nvs - 1)) / nvs) on ∧ p ≤ vu ∧ nvu = vu - p) := by
  unfold sellStep at hs
  by_cases h0 : on = 0
  · simp only [h0, ite_true, Option.some.injEq, Prod.mk.injEq] at hs
    left; omega
  · simp only [h0, ite_false] at hs
    split at hs
    · contradiction
    · split at hs
      · contradiction
      · split at hs
        · contradiction
        · simp only [Option.some.injEq, Prod.mk.injEq] at hs
          right; obtain ⟨rfl, rfl, rfl⟩ := hs; omega

theorem curveSell_spec {vu vs k initVs a f : Nat} {r : CurveSell}
    (h : curveSell vu vs k initVs a f = some r) :
    0 < a ∧ r.onCurve = min a (initVs - vs) ∧ r.fromFloor = a ∧
    ∃ p, sellStep vu vs k r.onCurve = some (p, r.newVu, r.newVs) ∧
      r.fromReserve + r.fee = p - min r.onCurve p := by
  unfold curveSell at h
  by_cases h0 : a = 0
  · simp [h0] at h
  · simp only [h0, ite_false] at h
    split at h
    · contradiction
    · rename_i p nvu nvs hs
      simp only [Option.some.injEq] at h
      subst h
      refine ⟨by omega, rfl, rfl, p, hs, ?_⟩
      simp only
      have := Nat.min_le_right ((p * f / 10000) % U64) (p - min (min a (initVs - vs)) p)
      omega

theorem sell_accounting {vu vs k initVs solaAmount feeBps : Nat} {r : CurveSell}
    (h : curveSell vu vs k initVs solaAmount feeBps = some r) :
    r.fromFloor = solaAmount ∧
    r.onCurve ≤ solaAmount ∧
    r.newVu + r.newVs + r.fromReserve + r.fee = vu + vs ∧
    r.newVs = vs + r.onCurve ∧
    (vs ≤ initVs → r.newVs ≤ initVs) := by
  obtain ⟨_, hon, hff, p, hs, hres⟩ := curveSell_spec h
  rcases sellStep_spec hs with ⟨h0, hp, hvu, hvs⟩ | ⟨hpos, hvs, hp, hle, hvu⟩
  · subst hp; simp only [Nat.min_def] at hon hres; split at hon <;> split at hres <;> omega
  · have : r.onCurve ≤ p := by rw [hp]; exact Nat.le_max_right _ _
    have hm : min r.onCurve p = r.onCurve := Nat.min_eq_left this
    rw [hm] at hres
    simp only [Nat.min_def] at hon; split at hon <;> omega

/-- A sale never asks the market reserve for more premium than was paid in. -/
theorem sell_never_overdraws {vu vs solaAmount feeBps : Nat} {r : CurveSell}
    (hsum : 2 * I ≤ vu + vs)
    (h : curveSell vu vs K I solaAmount feeBps = some r) :
    2 * I ≤ r.newVu + r.newVs := by
  obtain ⟨_, _, _, p, hs, _⟩ := curveSell_spec h
  rcases sellStep_spec hs with ⟨_, _, hvu, hvs⟩ | ⟨hpos, hvs, hp, hle, hvu⟩
  · omega
  · -- Either the seller took exactly `on_curve` (the sum is unchanged) …
    rcases Nat.le_total (vu - (K + (r.newVs - 1)) / r.newVs) r.onCurve with hc | hc
    · rw [Nat.max_eq_right hc] at hp; omega
    · -- … or the curve price: `vu` lands on `⌈K / new_vs⌉` and AM-GM does the rest.
      rw [Nat.max_eq_left hc] at hp
      have hpos' : 0 < r.newVs := by omega
      have hk : I * I ≤ (K + (r.newVs - 1)) / r.newVs * r.newVs := ceil_div_mul_ge K _ hpos'
      have := amgm _ _ I hk
      omega

/-! ## From `initialize` onward -/

/-- The curve states `buy_sola` and `sell_sola` can reach from `initialize` (any fee). -/
inductive Reachable : Nat → Nat → Prop
  | init : Reachable I I
  | buy {vu vs u f r} : Reachable vu vs → curveBuy vu vs K u f = some r → Reachable r.newVu r.newVs
  | sell {vu vs a f r} : Reachable vu vs → curveSell vu vs K I a f = some r → Reachable r.newVu r.newVs

theorem reachable_invariant {vu vs : Nat} (h : Reachable vu vs) : vs ≤ I ∧ 2 * I ≤ vu + vs := by
  induction h with
  | init => omega
  | buy _ hb ih =>
    have := buy_accounting hb; omega
  | sell _ hs ih =>
    have := sell_accounting hs
    exact ⟨this.2.2.2.2 ih.1, sell_never_overdraws ih.2 hs⟩

/-! ## The small-buy revert, fixed

Before `.min(net)`, this trace ended in a refused 0.5 USDC purchase: rounding `new_vs` down
quoted the buyer one SOLA unit more than the USDC entering the curve. Now it goes through at
exactly the floor price, premium 0. -/

/-- Buy 2 USDC, sell 1.979996 SOLA back: the curve sits a unit above `K`. -/
def afterTrace : Option (Nat × Nat) := do
  let b ← curveBuy I I K 2_000_000 100
  let s ← curveSell b.newVu b.newVs K I 1_979_996 100
  pure (s.newVu, s.newVs)

theorem afterTrace_eq : afterTrace = some (1_000_000_000_002, 999_999_999_999) := by decide

/-- The curve's raw quote is one unit over the 495 000 USDC units that enter it … -/
theorem small_buy_quote_over_net : solaOut 1_000_000_000_002 999_999_999_999 K 495_000 = some 495_001 := by
  decide

/-- … and the purchase now goes through at the floor price instead of reverting. -/
theorem small_buy_goes_through :
    curveBuy 1_000_000_000_002 999_999_999_999 K 500_000 100 =
      some { fee := 5_000, solaOut := 495_000, premium := 0,
             newVu := 1_000_000_495_002, newVs := 999_999_504_999 } := by
  decide

end Soladrome
