import SoladromeFloor
-- `lake env lean Axioms.lean`: every theorem must rest on Lean's three standard axioms only
-- (propext, Classical.choice, Quot.sound). A `sorryAx` here means a proof is missing.
#print axioms Soladrome.buy_accounting
#print axioms Soladrome.sell_accounting
#print axioms Soladrome.sell_never_overdraws
#print axioms Soladrome.reachable_invariant
#print axioms Soladrome.buy_not_refused_by_floor
#print axioms Soladrome.small_buy_goes_through
