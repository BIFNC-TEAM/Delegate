// A short burst while a small upload can still finish, then return to the
// screen's normal cadence. Each delay starts only after a read finishes.
export function knowledgePollDelay(reads: number, steadyMs: number) {
  return reads < 8 ? 500 : reads < 12 ? 2_000 : steadyMs;
}
