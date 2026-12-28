import type { SkillRegistryEntry } from "./contracts.js";

type SkillOrigin = Pick<SkillRegistryEntry, "source" | "sourceUrl">;

/** The libraries that Sisyphus synchronizes. The key is the one the control plane reports. */
export const skillLibraries = [
  {
    key: "openskills",
    name: "OpenSkills",
    author: "CODE-SAURABH",
    url: "https://github.com/CODE-SAURABH/OpenSkills",
    license: "MIT",
  },
  {
    key: "ecc",
    name: "ECC",
    author: "Affaan Mustafa",
    url: "https://github.com/affaan-m/ECC",
    license: "MIT",
  },
] as const;

/** The control plane stores this address for skills written here. It is not a real page. */
const customSkillsUrl = "https://sisyphus.local/custom-skills";
const customSkillsName = "Sisyphus Custom";

/** Whether the text was written in this workspace, so there is no other author to credit. */
export function isWrittenHere(skill: SkillOrigin): boolean {
  return skill.source === "custom" || skill.sourceUrl === customSkillsUrl;
}

/** Where a skill comes from: its library, or this workspace. */
export function sourceLabel(skill: SkillOrigin): string {
  switch (skill.source) {
    case "custom":
      return customSkillsName;
    case "enhanced":
      return "Local Enhanced";
    case "upstream":
      return libraryName(skill.sourceUrl);
    default: {
      const exhaustive: never = skill.source;
      return exhaustive;
    }
  }
}

/** An enhanced copy still contains the text it was made from. */
export function creditLabel(skill: SkillOrigin): string {
  return skill.source === "enhanced"
    ? `${sourceLabel(skill)}, based on ${isWrittenHere(skill) ? customSkillsName : libraryName(skill.sourceUrl)}`
    : sourceLabel(skill);
}

export function sourceFailureLabel(key: string): string {
  return skillLibraries.find((library) => library.key === key)?.name ?? key;
}

export function upstreamLibraryCounts(
  skills: readonly SkillOrigin[],
): readonly { readonly name: string; readonly count: number }[] {
  const counts = new Map<string, number>();
  for (const skill of skills) {
    if (skill.source !== "upstream") continue;
    const name = libraryName(skill.sourceUrl);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

function libraryName(sourceUrl: string): string {
  const address = comparableUrl(sourceUrl);
  const known = skillLibraries.find((library) => comparableUrl(library.url) === address);
  return known?.name ?? address;
}

function comparableUrl(url: string): string {
  return url.toLowerCase().replace(/^https?:\/\//u, "").replace(/(?:\.git)?\/*$/u, "");
}
