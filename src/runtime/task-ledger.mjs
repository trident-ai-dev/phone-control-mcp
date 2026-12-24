function clean(value, max = 300) {
  return typeof value === "string" ? value.replace(/[\r\n\t]+/g, " ").trim().slice(0, max) : "";
}

function uniqueId(value, fallback) {
  const id = clean(value, 48).toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return id || fallback;
}

function countedGoal(goal) {
  const match = /\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:different|distinct)\s+)?(conversations?|messages?|emails?|documents?|files?|forms?|accounts?|records?|items?|entries?)\b/i.exec(clean(goal, 5000));
  if (!match) return null;
  const numberWords = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const target = Number.isFinite(Number(match[1])) ? Number(match[1]) : numberWords[match[1].toLowerCase()];
  if (!Number.isInteger(target) || target < 1 || target > 1000) return null;
  return { target, unit: match[2].toLowerCase() };
}

export function createTaskLedger(goal) {
  const count = countedGoal(goal);
  return {
    schemaVersion: 1,
    objective: clean(goal, 5000),
    ...(count ? { itemTarget: count.target, itemUnit: count.unit } : {}),
    items: [],
    requirements: [{
      id: "goal_outcome",
      description: "The complete user-requested outcome is achieved.",
      successCriteria: count
        ? count.target + " distinct " + count.unit + " are completed and independently evidenced."
        : "The current phone state and accumulated evidence establish the original goal.",
      status: "open",
      evidence: [],
      updatedAt: new Date().toISOString()
    }],
    steps: [],
    updatedAt: new Date().toISOString()
  };
}

export function mergeTaskPlan(ledger, plan) {
  const next = ledger || createTaskLedger("");
  if (!plan || typeof plan !== "object") return next;
  if (typeof plan.objective === "string" && plan.objective.trim()) next.objective = clean(plan.objective, 1000);
  const target = Number(plan.itemTarget ?? plan.targetCount);
  if (Number.isInteger(target) && target > 0 && target <= 1000) next.itemTarget = target;
  if (typeof plan.itemUnit === "string" && plan.itemUnit.trim()) next.itemUnit = clean(plan.itemUnit, 80);
  if (Array.isArray(plan.requirements) && plan.requirements.length) {
    // Treat each planner plan as an incremental extension/revision, not a
    // replacement. Previously verified requirements survive omission from
    // later compact plans.
    const existing = new Map((next.requirements || []).map(item => [item.id, item]));
    for (const [index, item] of plan.requirements.slice(0, 256).entries()) {
      if (!item || typeof item !== "object") continue;
      const id = uniqueId(item.id, "requirement_" + (index + 1));
      const prior = existing.get(id);
      const merged = {
        id,
        description: clean(item.description || item.requirement, 240) || prior?.description || "Required outcome",
        successCriteria: clean(item.successCriteria || item.doneWhen, 320) || prior?.successCriteria || "",
        status: prior?.status === "verified" ? "verified" : (prior?.status === "claimed" ? "claimed" : "open"),
        evidence: Array.isArray(prior?.evidence) ? prior.evidence.slice(-3) : [],
        plannerClaim: prior?.plannerClaim === true,
        claimedEvidence: prior?.claimedEvidence || "",
        updatedAt: new Date().toISOString()
      };
      if (prior) Object.assign(prior, merged);
      else next.requirements.push(merged);
    }
    next.requirements = next.requirements.slice(-256);
  }
  if (Array.isArray(plan.steps)) {
    const existing = new Map((next.steps || []).map(item => [item.id, item]));
    for (const [index, item] of plan.steps.slice(0, 500).entries()) {
      const id = uniqueId(item?.id, "step_" + (index + 1));
      const prior = existing.get(id);
      const merged = {
        id,
        description: clean(item?.description || item?.name || item, 240) || prior?.description || "",
        status: prior?.status === "verified" || item?.status === "verified" ? "verified" : "open"
      };
      if (prior) Object.assign(prior, merged);
      else if (merged.description) next.steps.push(merged);
    }
    next.steps = next.steps.slice(-500);
  }
  next.updatedAt = new Date().toISOString();
  return next;
}

export function applyPlannerProgress(ledger, progress) {
  const next = ledger || createTaskLedger("");
  if (!progress || typeof progress !== "object") return next;
  for (const claim of (Array.isArray(progress.requirements) ? progress.requirements : []).slice(0, 256)) {
    const id = uniqueId(claim?.id, "");
    const item = (next.requirements || []).find(requirement => requirement.id === id);
    if (!item) continue;
    const evidence = clean(claim.evidence, 320);
    item.plannerClaim = ["done", "verified", "complete"].includes(String(claim.status || "").toLowerCase());
    item.lastObservation = clean(claim.observation, 220);
    if (evidence) item.claimedEvidence = evidence;
    item.status = item.status === "verified" ? "verified" : (item.plannerClaim ? "claimed" : "open");
    item.updatedAt = new Date().toISOString();
  }
  for (const claim of (Array.isArray(progress.items) ? progress.items : []).slice(0, 1000)) {
    if (!claim || typeof claim !== "object") continue;
    const id = uniqueId(claim.id, "");
    if (!id) continue;
    const existing = next.items.find(item => item.id === id);
    const plannerClaim = ["done", "verified", "complete", "claimed"].includes(String(claim.status || "").toLowerCase());
    const entry = {
      id,
      label: clean(claim.label || claim.name || id, 160),
      status: existing?.status === "verified" ? "verified" : (plannerClaim ? "claimed" : "open"),
      plannerClaim,
      claimedEvidence: clean(claim.evidence, 320),
      observation: clean(claim.observation, 220),
      updatedAt: new Date().toISOString()
    };
    if (existing) Object.assign(existing, entry);
    else next.items.push(entry);
  }
  next.items = next.items.slice(-1000);
  next.updatedAt = new Date().toISOString();
  return next;
}

export function applyAuditResult(ledger, audit) {
  const next = ledger || createTaskLedger("");
  if (!audit || typeof audit !== "object") return next;
  // Preserve independently verified work across the long session. The auditor
  // may revisit a prior item and explicitly reopen it if current evidence
  // contradicts the previous result; omission alone does not erase progress.
  for (const result of (Array.isArray(audit.requirements) ? audit.requirements : []).slice(0, 256)) {
    const id = uniqueId(result?.id, "");
    const item = (next.requirements || []).find(requirement => requirement.id === id);
    if (!item) continue;
    const evidence = clean(result.evidence, 320);
    const verified = result.satisfied === true && evidence.length > 0;
    item.status = verified ? "verified" : "open";
    if (verified) item.evidence = [...(item.evidence || []).filter(value => value !== evidence), evidence].slice(-3);
    else item.evidence = [];
    item.updatedAt = new Date().toISOString();
  }
  for (const result of (Array.isArray(audit.items) ? audit.items : []).slice(0, 1000)) {
    const id = uniqueId(result?.id, "");
    if (!id) continue;
    const item = (next.items || []).find(candidate => candidate.id === id);
    if (!item) continue;
    const evidence = clean(result.evidence, 320);
    const verified = result.satisfied === true && evidence.length > 0;
    item.status = verified ? "verified" : "open";
    item.evidence = verified ? evidence : "";
    item.observation = clean(result.observation, 220);
    item.updatedAt = new Date().toISOString();
  }
  next.updatedAt = new Date().toISOString();
  return next;
}

export function ledgerSummary(ledger) {
  const requirements = Array.isArray(ledger?.requirements) ? ledger.requirements : [];
  const items = Array.isArray(ledger?.items) ? ledger.items : [];
  const verifiedItems = items.filter(item => item.status === "verified").length;
  return {
    objective: clean(ledger?.objective, 1000),
    itemTarget: Number(ledger?.itemTarget) || 0,
    itemUnit: clean(ledger?.itemUnit, 80),
    itemProgress: {
      planned: Number(ledger?.itemTarget) || 0,
      claimed: items.filter(item => item.status === "claimed").length,
      verified: verifiedItems
    },
    items: items.slice(-1000).map(item => ({
      id: item.id, label: item.label, status: item.status,
      evidence: item.evidence || "", plannerClaim: item.plannerClaim === true,
      claimedEvidence: item.claimedEvidence || "", observation: item.observation || ""
    })),
    total: requirements.length,
    verified: requirements.filter(item => item.status === "verified").length,
    claimed: requirements.filter(item => item.status === "claimed").length,
    open: requirements.filter(item => item.status !== "verified").map(item => ({
      id: item.id, description: item.description, successCriteria: item.successCriteria, status: item.status
    })),
    requirements: requirements.map(item => ({
      id: item.id, description: item.description, successCriteria: item.successCriteria,
      status: item.status, evidence: (item.evidence || []).slice(-2),
      plannerClaim: item.plannerClaim === true, claimedEvidence: item.claimedEvidence || ""
    }))
  };
}

export function isLedgerVerified(ledger) {
  const requirements = Array.isArray(ledger?.requirements) ? ledger.requirements : [];
  const items = Array.isArray(ledger?.items) ? ledger.items : [];
  const target = Number(ledger?.itemTarget) || 0;
  const itemCountSatisfied = target === 0 || items.filter(item => item.status === "verified").length >= target;
  return requirements.length > 0 && requirements.every(item => item.status === "verified") && itemCountSatisfied;
}
