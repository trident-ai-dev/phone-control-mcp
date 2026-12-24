export async function launchAndVerifyForeground({
  launch,
  snapshot,
  packageName,
  appName,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  attempts = 10,
  intervalMs = 100
} = {}) {
  if (typeof launch !== "function" || typeof snapshot !== "function") {
    throw new TypeError("launchAndVerifyForeground requires launch and snapshot functions");
  }
  const result = await launch(packageName ? { packageName } : { appName });
  if (result?.ok !== true) return result;
  if (result.available === false || result.launched === false) {
    return { ...result, ok: false, error: "app_not_available" };
  }
  const expectedPackage = String(result.packageName || packageName || "").trim();
  if (!expectedPackage) {
    return { ...result, ok: false, error: "launch_target_unverified" };
  }

  let foregroundPackage = "";
  const boundedAttempts = Math.max(1, Math.min(20, Number.isInteger(attempts) ? attempts : 10));
  const boundedInterval = Math.max(40, Math.min(300, Number(intervalMs) || 100));
  for (let attempt = 0; attempt < boundedAttempts; attempt++) {
    const tree = await snapshot();
    foregroundPackage = String(tree?.packageName || "");
    if (foregroundPackage === expectedPackage) {
      return { ...result, foregroundConfirmed: true, foregroundPackage, foregroundSnapshot: tree };
    }
    if (attempt + 1 < boundedAttempts) await sleep(boundedInterval);
  }
  return {
    ...result,
    ok: false,
    foregroundConfirmed: false,
    foregroundPackage,
    error: "launch_not_foreground"
  };
}
