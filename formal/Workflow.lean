import Lean

-- One logical delivery key, with serialized acceptance. This does not assume
-- exactly-once transport or prove that an external provider deduplicates.
def accept (seen : List Nat) (key : Nat) : List Nat :=
  if key ∈ seen then seen else key :: seen

theorem retry (seen : List Nat) (key : Nat) :
    accept (accept seen key) key = accept seen key := by
  by_cases h : key ∈ seen <;> simp [accept, h]

theorem independent (seen : List Nat) (a b : Nat) (h : a ≠ b) :
    (a ∈ accept seen b) ↔ a ∈ seen := by
  unfold accept
  split <;> simp [h]

-- A late failure may update only an unfinished, current job.
def failJob (current observed : Nat) (completed : Bool) :=
  current == observed && !completed

theorem terminal (current observed : Nat) : failJob current observed true = false := by
  simp [failJob]

-- Revocation removes one grant, preserving other paths.
def readable (grants : List Nat) (removed : Nat) :=
  !(grants.filter (· != removed)).isEmpty

theorem revoke (grants : List Nat) (removed : Nat) :
    readable grants removed = true ↔ ∃ g ∈ grants, g ≠ removed := by
  simp [readable, List.isEmpty_iff, List.filter_eq_nil_iff]

def main : IO Unit := IO.println <| Lean.Json.compress <| Lean.Json.mkObj [
  ("unique", Lean.toJson (([0,1,2,0,1,2] : List Nat).foldl accept []).length),
  ("sameRoom", Lean.toJson (accept (accept [] 0) 0).length),
  ("lateFailure", Lean.toJson (failJob 0 0 true)),
  ("alternate", Lean.toJson (readable [0,1] 0)),
  ("revoked", Lean.toJson (readable [1] 1))]
