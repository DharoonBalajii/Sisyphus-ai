const maximumSkillCharacters = 8_000;
const maximumTotalCharacters = 12_000;

/**
 * Skills can be long, and every agent on every attempt pays for them. The best match comes
 * first and gets the most room. Each one is cut at a section heading, so an agent never
 * receives half an instruction.
 */
export function compactSkills<T extends { readonly instructions: string }>(skills: readonly T[]): readonly T[] {
  let remaining = maximumTotalCharacters;
  return skills.flatMap((skill) => {
    const instructions = compact(skill.instructions, Math.min(maximumSkillCharacters, remaining));
    if (instructions.length === 0) return [];
    remaining -= instructions.length;
    return [{ ...skill, instructions }];
  });
}

function compact(instructions: string, limit: number): string {
  // The frontmatter is for the registry, not for the agent.
  const body = instructions.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, "").trim();
  if (body.length <= limit) return body;
  const head = body.slice(0, limit);
  const section = head.lastIndexOf("\n## ");
  const paragraph = head.lastIndexOf("\n\n");
  return head.slice(0, section > limit / 3 ? section : Math.max(paragraph, 0)).trim();
}
