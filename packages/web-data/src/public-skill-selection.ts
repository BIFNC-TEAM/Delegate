/** The optional opaque suffix pins a UI choice to the version that supplied it. */
export const publicSkillSelectionPrefix = /^\$(@[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,127})(?:~([a-f0-9]{64}))?(?:[ \t]+|\r?\n)/i;

export function stripPublicSkillSelectionPrefix(text: string): string {
  const prefix = publicSkillSelectionPrefix.exec(text);
  return prefix ? text.slice(prefix[0].length).trimStart() : text;
}
