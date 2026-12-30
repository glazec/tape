import Lean

-- One attempt, linearized at each guarded database write. Target identifiers
-- are opaque naturals. Authorization, token lookup and media validation are
-- external preconditions. The model says nothing about file durability.
inductive Phase where
  | notified | started | sealed | uploading | uploaded | completed | failed
  deriving DecidableEq, Repr, Lean.ToJson
open Phase

structure Attempt where
  phase : Phase
  target : Nat
  deriving DecidableEq, Repr

inductive Event where
  | claim | move (destination : Nat) | finish
  | commit (observed : Nat) | fail
  | prepare | timeout (stale saved : Bool)
  | sdkSeal (fallback : Bool) | sdkResult (fallback success : Bool)
open Event

def pending : Phase → Bool
  | started | sealed | uploading => true
  | _ => false

def step (a : Attempt) : Event → Attempt
  | claim => if a.phase == notified then {a with phase := started} else a
  | move dest => if a.phase == started then {a with target := dest} else a
  | finish => if a.phase == started then {a with phase := sealed} else a
  | commit seen => if seen == a.target && pending a.phase then {a with phase := completed} else a
  | fail => if pending a.phase then {a with phase := failed} else a
  | prepare => if pending a.phase then {a with phase := sealed} else a
  | timeout stale saved =>
    if a.phase == uploading && stale && !saved then {a with phase := failed} else a
  | sdkSeal fallback =>
    if !fallback && (a.phase == started || a.phase == uploading) then {a with phase := sealed} else a
  | sdkResult fallback success =>
    if !fallback && (a.phase == sealed || a.phase == uploading || a.phase == uploaded)
    then {a with phase := if success then completed else failed} else a

theorem terminal_stable (a : Attempt) (h : a.phase = completed ∨ a.phase = failed)
    (events : List Event) : events.foldl step a = a := by
  induction events with
  | nil => rfl
  | cons e es ih =>
    have stable : step a e = a := by
      rcases h with h | h <;> cases e <;> simp [step, h, pending]
    rw [List.foldl_cons, stable, ih]

-- A media object key is bound to the observed meeting. Capture failure
-- follows the attempt instead and settles its current target.
theorem stale_commit (a : Attempt) (seen : Nat) (h : seen ≠ a.target) :
    step a (commit seen) = a := by simp [step, h]

theorem pending_failure (a : Attempt) (h : pending a.phase = true) :
    step a fail = ⟨failed, a.target⟩ := by simp [step, h]

theorem failure_after_moves (initial : Nat) (moves : List Nat) :
    let a := (moves.map move).foldl step ⟨started, initial⟩
    step a fail = ⟨failed, a.target⟩ := by
  induction moves generalizing initial with
  | nil => rfl
  | cons dest rest ih => exact ih dest

theorem commit_destination (a : Attempt) (seen : Nat) (h : a.phase ≠ completed)
    (ok : (step a (commit seen)).phase = completed) :
    seen = a.target ∧ (step a (commit seen)).target = seen := by
  simp [step] at ok ⊢
  split at ok <;> simp_all

def frozen (p : Phase) := p ≠ started ∧ p ≠ notified

theorem frozen_target (a : Attempt) (h : frozen a.phase) (events : List Event) :
    (events.foldl step a).target = a.target := by
  induction events generalizing a with
  | nil => rfl
  | cons e es ih =>
    have inv : frozen (step a e).phase ∧ (step a e).target = a.target := by
      obtain ⟨hs, hn⟩ := h
      cases e <;> simp [step, hs, hn, frozen] <;> (repeat' split) <;> simp_all
    exact (ih _ inv.1).trans inv.2

theorem fallback_ignores_sdk (a : Attempt) (ok : Bool) :
    step a (sdkSeal true) = a ∧ step a (sdkResult true ok) = a := by
  simp [step]

-- Seconds, with non-null timestamps as required by the production schema.
def reserved (p : Phase) (expires updated now : Nat) : Bool :=
  match p with
  | started => decide (now < expires)
  | sealed => decide (now < expires ∨ now ≤ updated + 21600)
  | uploading | uploaded => true
  | _ => false

def uploadAllowed (p : Phase) (expires start : Nat) (same : Bool) :=
  pending p && same && decide (start ≤ expires)

theorem release (expires updated now start : Nat) (he : expires ≤ now)
    (hu : updated + 21600 < now) (hs : start ≤ expires) :
    reserved sealed expires updated now = false ∧ uploadAllowed sealed expires start true = true := by
  simp [reserved, uploadAllowed, pending, hs]; omega

theorem no_early_release (expires updated now : Nat)
    (h : now < expires ∨ now ≤ updated + 21600) :
    reserved sealed expires updated now = true := by simp [reserved, h]

-- One released attempt, no earlier media. The shared timeline lock
-- serializes manual import and local completion. Later intentional captures
-- are separate attempts, outside this single-attempt invariant.
structure Timeline where
  imported : Bool := false
  saved : Bool := false
  localJob : Bool := false
  deriving DecidableEq

inductive Arrival where
  | manual | localUpload
open Arrival

def accept (m : Timeline) : Arrival → Timeline
  | manual => if m.saved then m else {m with imported := true}
  | localUpload => {m with saved := true, localJob := !m.imported}

theorem no_duplicate (events : List Arrival) (m : Timeline)
    (safe : m.localJob = true → m.saved = true ∧ m.imported = false) :
    let final := events.foldl accept m
    final.localJob = true → final.saved = true ∧ final.imported = false := by
  induction events generalizing m with
  | nil => exact safe
  | cons e es ih =>
    apply ih
    cases e <;> simp [accept] <;> (repeat' split) <;> simp_all

theorem late_copy_preserved (m : Timeline) (h : m.imported = true) :
    accept m localUpload = ⟨true, true, false⟩ := by simp [accept, h]

-- Seconds since sending the last request. A 15s deadline releases a hung
-- request independently of network completion. Assumes the timer runs.
def due (recent visible busy : Bool) (elapsed : Nat) :=
  visible && (!busy || decide (15 ≤ elapsed)) && (recent || decide (60 ≤ elapsed))

theorem background_quiet (recent busy : Bool) (elapsed : Nat) :
    due recent false busy elapsed = false := by simp [due]

theorem single_pending (recent visible : Bool) (elapsed : Nat) (h : elapsed < 15) :
    due recent visible true elapsed = false := by simp [due, Nat.not_le.mpr h]

theorem visible_deadline (recent busy : Bool) (elapsed : Nat)
    (h : (if recent then 15 else 60) ≤ elapsed) :
    due recent true busy elapsed = true := by
  cases recent <;> simp [due] at * <;> omega

-- Recording row with a bot ID. Presence alone is insufficient during fallback.
inductive Bot where
  | unknown | joining | waiting_room | in_call | recording
  deriving Lean.ToJson

def cloud (bot : Bot) (localActive : Bool) : Bool :=
  match bot with
  | .recording => true
  | .unknown => !localActive
  | _ => false

theorem overlap (bot : Bot) : cloud bot true = true ↔ bot = .recording := by
  cases bot <;> simp [cloud]

open Lean in
def main : IO Unit := do
  let phases := [notified, started, sealed, uploading, uploaded, completed, failed]
  let flags := [true, false]
  let failures := phases.flatMap fun p => flags.map fun same =>
    let a : Attempt := ⟨p, if same then 0 else 1⟩
    (p, same, (step a fail).phase)
  let arrivals := flags.map fun importFirst =>
    let events := if importFirst then [manual, localUpload, localUpload] else [localUpload, manual]
    let m := events.foldl accept {}
    Json.mkObj [("importFirst", toJson importFirst), ("saved", toJson m.saved),
      ("imported", toJson m.imported), ("queued", toJson m.localJob)]
  let stalled := flags.flatMap fun recent =>
    [5, 10, 15, 20, 55, 60].map fun elapsed => Json.mkObj [("recent", toJson recent),
      ("elapsed", toJson elapsed), ("due", toJson (due recent true true elapsed))]
  let writes := phases.map fun p =>
    let afterEvent := fun e => step ⟨p, 0⟩ e
    Json.mkObj [("phase", toJson p), ("finish", toJson (afterEvent finish).phase),
      ("prepare", toJson (afterEvent prepare).phase), ("move", toJson ((afterEvent (move 1)).target == 1)),
      ("commit", toJson (afterEvent (commit 0)).phase), ("staleCommit", toJson (afterEvent (commit 1)).phase),
      ("timeout", toJson (afterEvent (timeout true false)).phase)]
  let sdk := phases.flatMap fun p => flags.map fun fallback =>
    let afterEvent := fun e => (step ⟨p, 0⟩ e).phase
    Json.mkObj [("phase", toJson p), ("fallback", toJson fallback),
      ("seal", toJson (afterEvent (sdkSeal fallback))),
      ("success", toJson (afterEvent (sdkResult fallback true))),
      ("failure", toJson (afterEvent (sdkResult fallback false)))]
  let reservations := phases.flatMap fun p => [21599, 21600, 21601, 21602].map fun now =>
    Json.mkObj [("phase", toJson p), ("now", toJson now),
      ("expiredAtLimit", toJson (reserved p 21600 0 now)), ("expiresLater", toJson (reserved p 21602 0 now))]
  let uploads := phases.flatMap fun p => flags.flatMap fun same =>
    [99,100,101].map fun start => Json.mkObj
      [("phase", toJson p), ("same", toJson same), ("start", toJson start),
       ("allowed", toJson (uploadAllowed p 100 start same))]
  let bots := [Bot.unknown, .joining, .waiting_room, .in_call, .recording].flatMap fun bot =>
    flags.map fun active => Json.mkObj [("bot", toJson bot), ("active", toJson active),
      ("cloud", toJson (cloud bot active))]
  let ticks := flags.flatMap fun recent => flags.flatMap fun visible =>
    [5, 55, 60].map fun elapsed => Json.mkObj [("recent", toJson recent), ("visible", toJson visible),
      ("elapsed", toJson elapsed), ("due", toJson (due recent visible false elapsed))]
  IO.println (Json.mkObj [("arrivals", toJson arrivals), ("stalled", toJson stalled), ("writes", toJson writes), ("ticks", toJson ticks), ("failures", toJson failures), ("sdk", toJson sdk),
    ("reservations", toJson reservations), ("uploads", toJson uploads), ("bots", toJson bots)]).pretty
