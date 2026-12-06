export function releaseCommit(value: unknown = process.env.TASKROUTE_BUILD_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ??
  process.env.RENDER_GIT_COMMIT ?? process.env.RAILWAY_GIT_COMMIT_SHA) {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value) ? value.toLowerCase() : null;
}

export function matchesCheckoutRelease(value: unknown, protocol: number, build = releaseCommit()) {
  if (!build || value === null || typeof value !== "object") return false;
  const { version, release } = value as { version?: unknown; release?: unknown };
  if (releaseCommit(version ?? null) !== build || release === null || typeof release !== "object") return false;
  const identity = release as Record<string, unknown>;
  return releaseCommit(identity.webSha ?? null) === build && releaseCommit(identity.checkoutSha ?? null) === build &&
    identity.requiredWorkerProtocol === protocol && identity.checkoutWorkerProtocol === protocol &&
    Array.isArray(identity.workerProtocols) && identity.workerProtocols.length === 1 && identity.workerProtocols[0] === protocol &&
    Array.isArray(identity.acceptingWorkerShas) && identity.acceptingWorkerShas.length > 0 &&
    identity.acceptingWorkerShas.every(sha => releaseCommit(sha ?? null) === build);
}

const lastLog = new Map<string, number>();

export function reportReadinessError(check: string, error: unknown) {
  const raw = error && typeof error === "object" && "code" in error ? error.code : undefined;
  // Log only stable diagnostic codes. SQL and transport messages can contain connection details.
  const code = typeof raw === "string" && /^[A-Z0-9_]{1,30}$/.test(raw) ? raw : "CHECK_FAILED";
  const key = check + "/" + code;
  const now = Date.now();
  if (now - (lastLog.get(key) ?? 0) < 60_000) return;
  lastLog.set(key, now);
  console.warn("TaskRoute readiness check failed", { check, code });
}
