module run_lifecycle {
  // The arms of one Twincast share a ledger and progress independently.
  // Retried operations can present a different amount.
  type Run = { phase: str, prior: str, receipt: bool, settlements: int,
    builder: str, verifier: str, verified: bool, passed: bool, expired: bool,
    state: str, cold_cross_family_verified: bool, end_user_evidence_attached: bool, mirari_check_passed: bool, debt: str, deadline: int, variedFactor: str }
  var runs: int -> Run
  var debits: List[(int, int, int)]
  var spend: int
  var clock: int

  pure val ids = Set(0, 1)
  // Internal factor names include effort (reasoning) and the legacy cmd factor.
  pure val factors = Set("model", "effort", "prompt", "skill", "mcp", "cmd")
  pure val emptyRun = { phase: "absent", prior: "absent", receipt: false,
    settlements: 0, builder: "builder", verifier: "", verified: false, passed: false,
    expired: false, debt: "none", state: "Pending", cold_cross_family_verified: false, end_user_evidence_attached: false, mirari_check_passed: false, deadline: 0, variedFactor: "" }
  action init = all {
    runs' = ids.mapBy(_ => emptyRun),
    debits' = [],
    spend' = 0,
    clock' = 0,
  }

  pure def edge(a, b) = or {
    a == b,
    a == "absent" and b == "queued",
    a == "queued" and Set("running", "failed").contains(b),
    a == "running" and Set("completed", "failed", "expired").contains(b),
    Set("completed", "failed", "expired").contains(a) and b == "settled",
  }
  action write(id, r) = all {
    runs' = runs.set(id, r), debits' = debits, spend' = spend, clock' = clock,
  }
  pure def move(r, phase) = { ...r, prior: r.phase, phase: phase }
  pure def validComparison(vary, differing) = factors.contains(vary) and differing == Set(vary)
  action dispatchTwincast(vary, differing) = all {
    validComparison(vary, differing),
    ids.forall(id => runs.get(id).phase == "absent"),
    runs' = ids.mapBy(id => { ...move(runs.get(id), "queued"), variedFactor: vary }),
    debits' = debits,
    spend' = spend,
    clock' = clock,
  }
  action claimSandbox(id) = all {
    runs.get(id).phase == "queued",
    write(id, { ...move(runs.get(id), "running"), deadline: clock + 1 }),
  }
  action completeBuild(id, ok) = {
    val r = runs.get(id)
    all {
      r.phase == "running",
      write(id, { ...move(r, if (ok) "completed" else "failed"), receipt: true }),
    }
  }
  action dispatchColdVerifier(id, family) = {
    val r = runs.get(id)
    all {
      r.phase == "completed", r.verifier == "", family != r.builder,
      write(id, { ...r, verifier: family }),
    }
  }
  action completeVerification(id, ok) = {
    val r = runs.get(id)
    all {
      r.phase == "completed", r.verifier != "", not(r.verified),
      write(id, { ...r, verified: true, passed: ok, cold_cross_family_verified: ok }),
    }
  }
  action settleRun(id) = {
    val r = runs.get(id)
    all {
      or { r.phase == "failed", r.phase == "expired", r.phase == "completed" and r.verified },
      write(id, { ...move(r, "settled"), settlements: r.settlements + 1 }),
    }
  }
  // A reaper tick advances the abstract clock and expires every due lease
  // with its receipt in the same action. Wall-clock ticks are periodic in D1.
  action expireLeaseAndReap = all {
    clock' = clock + 1,
    runs' = ids.mapBy(id => {
      val r = runs.get(id)
      if (r.phase == "running" and r.deadline <= clock + 1)
        { ...move(r, "expired"), expired: true, receipt: true }
      else r
    }),
    debits' = debits,
    spend' = spend,
  }
  action duplicateWebhookReplay = all {
    runs' = runs, debits' = debits, spend' = spend, clock' = clock,
  }
  action cancelRun(id) = {
    val r = runs.get(id)
    all {
      Set("queued", "running").contains(r.phase),
      write(id, { ...move(r, "failed"), receipt: true }),
    }
  }
  pure def hasDebit(ds, id, op) =
    ds.foldl(false, (found, d) => found or (d._1 == id and d._2 == op))
  action recordCostDebit(id, op, amount) = all {
    runs.get(id).phase != "absent",
    runs' = runs,
    clock' = clock,
    val replay = hasDebit(debits, id, op)
    all {
      debits' = if (replay) debits else debits.append((id, op, amount)),
      spend' = if (replay) spend else spend + amount,
    },
  }
  action openBreakGlassDebt(id) = {
    val r = runs.get(id)
    all {
      r.phase != "absent", r.debt == "none",
      write(id, { ...r, debt: "open" }),
    }
  }
  pure def canShip(r) = and {
    r.cold_cross_family_verified, r.end_user_evidence_attached, r.mirari_check_passed,
  }
  action attachEvidence(id) = {
    val r = runs.get(id)
    all { r.cold_cross_family_verified, write(id, { ...r, end_user_evidence_attached: true }) }
  }
  action passMirariCheck(id) = {
    val r = runs.get(id)
    all { r.end_user_evidence_attached, write(id, { ...r, mirari_check_passed: true }) }
  }
  action ship(id) = {
    val r = runs.get(id)
    all { r.phase == "settled", canShip(r), write(id, { ...r, state: "Shipped" }) }
  }
  action resolveBreakGlassDebt(id) = {
    val r = runs.get(id)
    all {
      r.debt == "open",
      write(id, { ...r, debt: "resolved" }),
    }
  }
  action step = {
    nondet id = ids.oneOf()
    nondet op = Set(0, 1).oneOf()
    nondet amount = Set(1, 2).oneOf()
    nondet family = Set("builder", "cold").oneOf()
    nondet ok = Set(true, false).oneOf()
    nondet vary = factors.oneOf()
    nondet differing = Set(Set(), Set(vary), Set("model", "prompt")).oneOf()
    any {
      dispatchTwincast(vary, differing), claimSandbox(id), completeBuild(id, ok),
      dispatchColdVerifier(id, family), completeVerification(id, ok),
      settleRun(id), expireLeaseAndReap, duplicateWebhookReplay,
      cancelRun(id), recordCostDebit(id, op, amount), openBreakGlassDebt(id),
      attachEvidence(id), passMirariCheck(id), ship(id), resolveBreakGlassDebt(id),
    }
  }

  val noDoubleSettlement = ids.forall(id => {
    val r = runs.get(id)
    r.settlements == (if (r.phase == "settled") 1 else 0)
  })
  val noOrphanRunningWithoutReceipt = ids.forall(id => {
    val r = runs.get(id)
    and {
      r.phase != "running" or r.deadline > clock,
      not(r.expired) or (r.receipt and Set("expired", "settled").contains(r.phase)),
    }
  })
  val strictCrossFamilyVerification = ids.forall(id => {
    val r = runs.get(id)
    not(r.passed) or (r.verifier != "" and r.builder != r.verifier)
  })
  val noDoubleCostDebit = and {
    debits.foldl(Set(), (seen, d) => seen.union(Set((d._1, d._2)))).size() == debits.length(),
    spend == debits.foldl(0, (total, d) => total + d._3),
  }
  val stateTransitionTotality = ids.forall(id => edge(runs.get(id).prior, runs.get(id).phase))
  val inv_shipped_requires_inescapable_d192 = ids.forall(id => {
    val r = runs.get(id)
    (r.state == "Shipped") implies (r.cold_cross_family_verified and r.end_user_evidence_attached and r.mirari_check_passed)
  })
  val buildsArePaired = {
    val control = runs.get(0)
    val treatment = runs.get(1)
    or {
      control.phase == "absent" and treatment.phase == "absent",
      and {
        control.phase != "absent", treatment.phase != "absent",
        control.variedFactor == treatment.variedFactor, factors.contains(control.variedFactor),
      },
    }
  }
  val allInvariants = and {
    noDoubleSettlement, noOrphanRunningWithoutReceipt, strictCrossFamilyVerification,
    noDoubleCostDebit, stateTransitionTotality, inv_shipped_requires_inescapable_d192, buildsArePaired,
  }

  run verificationTest = init.then(dispatchTwincast("prompt", Set("prompt")))
    .expect(allInvariants and ids.forall(id => runs.get(id).phase == "queued"))
    .then(claimSandbox(0))
    .then(completeBuild(0, true)).then(dispatchColdVerifier(0, "cold"))
    .then(completeVerification(0, true)).then(settleRun(0)).then(duplicateWebhookReplay)
    .expect(allInvariants and runs.get(0).passed and runs.get(0).settlements == 1)
  run expiryTest = init.then(dispatchTwincast("effort", Set("effort"))).then(claimSandbox(1))
    .then(expireLeaseAndReap).then(settleRun(1))
    .expect(allInvariants and runs.get(1).expired and runs.get(1).receipt)
  run replayAndDebtTest = init
    .expect(not(validComparison("skill", Set()))
      and not(validComparison("skill", Set("skill", "model")))
      and not(validComparison("skill", Set("model"))))
    .then(dispatchTwincast("skill", Set("skill"))).then(cancelRun(0))
    .then(recordCostDebit(0, 0, 1)).then(recordCostDebit(0, 0, 2))
    .then(openBreakGlassDebt(0)).then(resolveBreakGlassDebt(0))
    .expect(allInvariants and spend == 1 and runs.get(0).state != "Shipped")
  run shippingGuardsTest = init.then(dispatchTwincast("model", Set("model")))
    .then(claimSandbox(0)).then(completeBuild(0, true)).then(dispatchColdVerifier(0, "cold"))
    .then(completeVerification(0, true)).then(settleRun(0))
    .expect(not(canShip(runs.get(0))))
    .then(attachEvidence(0)).expect(not(canShip(runs.get(0))))
    .then(passMirariCheck(0)).then(ship(0))
    .expect(runs.get(0).state == "Shipped" and inv_shipped_requires_inescapable_d192)
  run shipWithoutProofTest = init.then(dispatchTwincast("model", Set("model")))
    .then(claimSandbox(0)).then(completeBuild(0, true)).then(dispatchColdVerifier(0, "cold"))
    .then(completeVerification(0, true)).then(settleRun(0)).then(ship(0).fail())
  run missingGateTest = init.expect(Set(true, false).forall(v => Set(true, false).forall(e =>
    Set(true, false).forall(c => canShip({ ...emptyRun, cold_cross_family_verified: v,
      end_user_evidence_attached: e, mirari_check_passed: c }) == (v and e and c)))))
}
