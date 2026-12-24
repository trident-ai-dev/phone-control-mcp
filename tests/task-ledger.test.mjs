import test from "node:test";
import assert from "node:assert/strict";
import {
  createTaskLedger, mergeTaskPlan, applyPlannerProgress, applyAuditResult,
  ledgerSummary, isLedgerVerified
} from "../src/runtime/task-ledger.mjs";

test("task ledger records requirements and ordered steps without trusting planner claims", () => {
  let ledger = createTaskLedger("Complete five distinct tasks");
  ledger = mergeTaskPlan(ledger, {
    objective: "Complete five distinct items",
    requirements: [
      { id: "count", description: "Five distinct items are completed", successCriteria: "Five distinct results are visible in retained evidence" },
      { id: "summary", description: "Final summary is available", successCriteria: "A summary appears in the final result" }
    ],
    steps: [{ id: "step1", description: "Complete the items" }]
  });
  ledger = applyPlannerProgress(ledger, {
    requirements: [{ id: "count", status: "done", evidence: "Model thinks five are done" }]
  });
  assert.equal(ledger.requirements.find(item => item.id === "count").status, "claimed");
  assert.equal(isLedgerVerified(ledger), false);
  assert.equal(ledgerSummary(ledger).verified, 0);
});

test("task ledger requires evidence for every requirement before completion", () => {
  let ledger = mergeTaskPlan(createTaskLedger("Switch account"), {
    requirements: [
      { id: "goal_outcome", description: "The original user goal is achieved", successCriteria: "The final phone state confirms the goal" },
      { id: "identity", description: "Destination identity is active", successCriteria: "Visible active identity equals target" },
      { id: "stopped", description: "Agent stops", successCriteria: "No further actions after verification" }
    ]
  });
  ledger = applyAuditResult(ledger, {
    decision: "complete",
    requirements: [
      { id: "goal_outcome", satisfied: true, evidence: "Current app shows the requested final state" },
      { id: "identity", satisfied: true, evidence: "Current header shows exact destination" },
      { id: "stopped", satisfied: true, evidence: "Terminal state recorded" }
    ]
  });
  assert.equal(isLedgerVerified(ledger), true);
  assert.equal(ledgerSummary(ledger).verified, 3);
});

test("task ledger does not accept missing or empty evidence", () => {
  let ledger = mergeTaskPlan(createTaskLedger("Submit form"), {
    requirements: [{ id: "receipt", description: "Submission receipt is visible", successCriteria: "Receipt ID on confirmation page" }]
  });
  ledger = applyAuditResult(ledger, {
    decision: "complete",
    requirements: [{ id: "receipt", satisfied: true, evidence: "" }]
  });
  assert.equal(ledger.requirements[0].status, "open");
  assert.equal(isLedgerVerified(ledger), false);
});


test("counted goals support number words and never equate planner claims with verified items", () => {
  let ledger = createTaskLedger("Complete five distinct items as part of the workflow");
  assert.equal(ledger.itemTarget, 5);
  assert.equal(ledger.itemUnit, "items");
  ledger = applyPlannerProgress(ledger, {
    items: [1, 2, 3, 4, 5].map(n => ({
      id: "workflow_item_" + n, label: "Conversation " + n,
      status: "complete", evidence: "Model says sent"
    }))
  });
  assert.equal(isLedgerVerified(ledger), false);
  ledger = applyAuditResult(ledger, {
    requirements: [{ id: "goal_outcome", satisfied: true, evidence: "five distinct workflow items listed" }],
    items: [1, 2, 3, 4].map(n => ({
      id: "workflow_item_" + n, satisfied: true, evidence: "Conversation " + n + " verified"
    }))
  });
  assert.equal(isLedgerVerified(ledger), false);
  assert.equal(ledgerSummary(ledger).itemProgress.verified, 4);
  ledger = applyAuditResult(ledger, {
    requirements: [{ id: "goal_outcome", satisfied: true, evidence: "five distinct workflow items listed" }],
    items: [{
      id: "workflow_item_5", satisfied: true, evidence: "Workflow item 5 verified in final audit"
    }]
  });
  assert.equal(isLedgerVerified(ledger), true);
  assert.equal(ledgerSummary(ledger).itemProgress.verified, 5);
});


test("later task-plan extensions preserve earlier independently verified requirements and steps", () => {
  let ledger = mergeTaskPlan(createTaskLedger("Finish a multi-stage workflow"), {
    objective: "Finish a multi-stage workflow",
    requirements: [
      { id: "phase_one", description: "First phase is completed", successCriteria: "Phase one result is visible" }
    ],
    steps: [{ id: "step_one", description: "Complete first phase" }]
  });
  ledger = applyAuditResult(ledger, {
    requirements: [{ id: "phase_one", satisfied: true, evidence: "Phase one success panel confirmed" }]
  });
  assert.equal(ledger.requirements.find(item => item.id === "phase_one").status, "verified");
  ledger = mergeTaskPlan(ledger, {
    objective: "Finish a multi-stage workflow",
    requirements: [
      { id: "phase_two", description: "Second phase is completed", successCriteria: "Phase two result is visible" }
    ],
    steps: [{ id: "step_two", description: "Complete second phase" }]
  });
  assert.equal(ledger.requirements.find(item => item.id === "phase_one").status, "verified");
  assert.equal(ledger.requirements.find(item => item.id === "phase_two").status, "open");
  assert.ok(ledger.steps.some(item => item.id === "step_one"));
  assert.ok(ledger.steps.some(item => item.id === "step_two"));
});


test("long-horizon task graph retains hundreds of requirements, steps and distinct items", () => {
  let ledger = createTaskLedger("Complete a long multi-stage phone workflow");
  const requirements = Array.from({ length: 220 }, (_, index) => ({
    id: "requirement_" + index,
    description: "Workflow requirement " + index,
    successCriteria: "The observable outcome for requirement " + index + " is verified"
  }));
  const steps = Array.from({ length: 320 }, (_, index) => ({
    id: "step_" + index,
    description: "Perform workflow step " + index
  }));
  ledger = mergeTaskPlan(ledger, {
    objective: "Complete a long multi-stage phone workflow",
    requirements,
    steps
  });
  ledger = applyPlannerProgress(ledger, {
    items: Array.from({ length: 450 }, (_, index) => ({
      id: "item_" + index,
      label: "Distinct workflow item " + index,
      status: "claimed",
      evidence: "Planner claim only"
    }))
  });
  assert.ok(ledger.requirements.length >= 220);
  assert.equal(ledger.steps.length, 320);
  assert.equal(ledger.items.length, 450);
  assert.equal(ledgerSummary(ledger).itemProgress.claimed, 450);
});
