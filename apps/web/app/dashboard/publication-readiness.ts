// Match the server's workbench exemptions without weakening legacy releases.
export function publicationReadiness(id: string, checks: ReadonlyArray<{id: string; complete: boolean}>) {
  const optional = (key: string) => id.startsWith("onboarding-") && (key === "knowledge" || key === "channel");
  const required = checks.filter(check => !optional(check.id));
  const completed = required.filter(check => check.complete).length;
  return { optional, required: required.length, completed, ready: required.length > 0 && completed === required.length };
}
