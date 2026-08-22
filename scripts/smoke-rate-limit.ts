// Smoke test for the per-action rate limiter (chat-system-spec.md §14).
// Exercises the in-memory fallback path (no Redis required) — the Redis
// path uses the same counter contract via cache.incrWindow.
//
//   npx tsx scripts/smoke-rate-limit.ts
//
// Read-only: touches no database, safe to run anywhere.

import { checkActionLimit, ACTION_LIMITS, type RateLimitAction } from "../utils/rate-limit.js";

let failures = 0;

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

async function exercise(action: RateLimitAction) {
  const user = `rl-test-${Math.random().toString(36).slice(2)}`;
  const { max } = ACTION_LIMITS[action];
  let allowedCount = 0;
  let firstBlocked: Awaited<ReturnType<typeof checkActionLimit>> | null = null;
  for (let i = 0; i < max + 2; i++) {
    const verdict = await checkActionLimit(action, user);
    if (verdict.allowed) allowedCount++;
    else if (!firstBlocked) firstBlocked = verdict;
  }
  return { max, allowedCount, firstBlocked };
}

async function main() {
  for (const action of Object.keys(ACTION_LIMITS) as RateLimitAction[]) {
    const { max, windowMs } = ACTION_LIMITS[action];
    const { allowedCount, firstBlocked } = await exercise(action);
    check(
      `${action}: exactly ${max} hits allowed`,
      allowedCount === max,
      `got ${allowedCount}`,
    );
    check(
      `${action}: blocked verdict carries sane Retry-After`,
      !!firstBlocked &&
        Number.isFinite(firstBlocked.retryAfterSeconds) &&
        firstBlocked.retryAfterSeconds >= 1 &&
        firstBlocked.retryAfterSeconds <= Math.ceil(windowMs / 1000),
      JSON.stringify(firstBlocked),
    );
  }

  // Independent users don't share windows.
  const a = await checkActionLimit("join-request", `ind-a-${Date.now()}`);
  const b = await checkActionLimit("join-request", `ind-b-${Date.now()}`);
  check("per-user isolation", a.allowed && b.allowed);

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll rate-limit checks passed ✓");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
