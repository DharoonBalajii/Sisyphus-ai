import type { AgentPatchProposal } from "@sisyphus/domain";

export interface ProductContract {
  readonly productName: "Sisyphus";
  readonly requiredVisibleTerms: readonly string[];
  readonly requiredConcepts: readonly string[];
  readonly forbiddenPlaceholderTerms: readonly string[];
}

export class WorkforceShapeError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkforceShapeError";
  }
}

export function deriveProductContract(request: string): ProductContract | undefined {
  if (!/\bsisyphus\b/iu.test(request)) return undefined;
  return {
    productName: "Sisyphus",
    requiredVisibleTerms: ["Sisyphus"],
    requiredConcepts: ["AI Engineering HR", "agent workforce"],
    forbiddenPlaceholderTerms: ["Welcome to Our Website", "Simple Landing Page", "Logo"],
  };
}

type ImplementationDomain =
  | "full-stack"
  | "authentication"
  | "database"
  | "frontend"
  | "backend"
  | "devops";

/**
 * Roles are matched on whole words. Substring matching misread "builder" as a UI role
 * and "testimonials" as a test role, which silently changed what an agent may do.
 */
function roleWords(role: string): readonly string[] {
  return role
    .trim()
    .toLowerCase()
    .replaceAll(/\bfront[ -]end\b/gu, "frontend")
    .replaceAll(/\bback[ -]end\b/gu, "backend")
    .replaceAll(/\bfull[ -]?stack\b/gu, "fullstack")
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0);
}

/** Someone who only judges, whatever else the title says. */
const judgingWord = /^(?:qa|quality|review(?:s|er|ers|ing)?|testers?|audit(?:s|or|ors|ing)?)$/u;
/** Someone who makes something, so a "test engineer" writes tests and a "documentation writer" writes documents. */
const makingWord = /^(?:engineer|developer|programmer|implementer|builder|writer|author|optimi[sz]er)$/u;
const assuranceWord = /^(?:test(?:s|ing)?|security|design(?:er|ers)?)$/u;
const advisoryWord = /^(?:architect(?:s|ure)?|product|requirements?|research(?:er|ers)?|accessibility|performance|documentation)$/u;

export function isReviewRole(role: string): boolean {
  const words = roleWords(role);
  if (words.some((word) => judgingWord.test(word))) return true;
  if (words.some((word) => makingWord.test(word))) return false;
  if (words.some((word) => assuranceWord.test(word))) return true;
  if (implementationDomainOf(role) !== undefined) return false;
  return words.some((word) => advisoryWord.test(word));
}

export function assignmentPhase(role: string): "build" | "review" {
  return isReviewRole(role) ? "review" : "build";
}

export function validateWorkforceShape(
  requirements: readonly { readonly specialistRole: string }[],
): void {
  const implementationRoles = requirements
    .map((requirement) => requirement.specialistRole.trim().toLowerCase())
    .filter((role) => !isReviewRole(role));
  const isFullstack = (role: string): boolean => implementationDomainOf(role) === "full-stack";
  const hasFullstack = implementationRoles.some(isFullstack);
  const hasSpecialistBuilder = implementationRoles.some((role) => !isFullstack(role));
  if (hasFullstack && hasSpecialistBuilder) {
    throw new WorkforceShapeError(
      "The workforce plan cannot assign a full-stack owner alongside other implementation owners. Choose one ownership strategy.",
    );
  }
  const assignedDomains = new Set<string>();
  for (const role of implementationRoles) {
    const domain = implementationDomainOf(role) ?? role;
    if (assignedDomains.has(domain)) {
      throw new WorkforceShapeError(
        `The workforce plan assigned more than one ${domain} implementation owner. Combine that domain into one isolated work package.`,
      );
    }
    assignedDomains.add(domain);
  }
}

/** The kind of work a role does, for comparing how well agents do it. */
export function workKind(role: string): string {
  return implementationDomainOf(role) ?? "general";
}

/** Every role resolves to one domain, so a combined title never inherits two conflicting path rules. */
function implementationDomainOf(role: string): ImplementationDomain | undefined {
  const words = roleWords(role);
  const has = (pattern: RegExp): boolean => words.some((word) => pattern.test(word));
  if (has(/^fullstack$/u)) return "full-stack";
  if (has(/^auth(?:entication|orization)?$/u)) return "authentication";
  if (has(/^(?:database|databases|db|data)$/u)) return "database";
  if (has(/^(?:frontend|ui|ux|visual)$/u)) return "frontend";
  if (has(/^(?:backend|api|apis|server)$/u)) return "backend";
  if (has(/^(?:devops|cloud|infra|infrastructure|deploy|deployment)$/u)) return "devops";
  return undefined;
}

/**
 * Checks that dependencies name earlier work that can actually finish: known build
 * requirements, no self reference, and no cycle.
 */
export function validateDependencies(
  requirements: readonly {
    readonly id: string;
    readonly specialistRole: string;
    readonly dependsOn?: readonly string[] | undefined;
  }[],
): void {
  const byId = new Map(requirements.map((requirement) => [requirement.id, requirement]));
  if (byId.size !== requirements.length) {
    throw new WorkforceShapeError("The workforce plan used the same requirement identifier twice.");
  }
  for (const requirement of requirements) {
    if (isReviewRole(requirement.specialistRole)) continue;
    for (const dependency of requirement.dependsOn ?? []) {
      const target = byId.get(dependency);
      if (target === undefined || dependency === requirement.id) {
        throw new WorkforceShapeError(`${requirement.id} depends on ${dependency}, which is not another requirement in the plan.`);
      }
      if (isReviewRole(target.specialistRole)) {
        throw new WorkforceShapeError(`${requirement.id} depends on the review requirement ${dependency}. Reviews run after every implementation.`);
      }
    }
  }
  const finished = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    if (finished.has(id)) return;
    if (visiting.has(id)) throw new WorkforceShapeError(`The workforce plan has a dependency cycle through ${id}.`);
    visiting.add(id);
    const requirement = byId.get(id);
    if (requirement !== undefined && !isReviewRole(requirement.specialistRole)) {
      for (const dependency of requirement.dependsOn ?? []) visit(dependency);
    }
    visiting.delete(id);
    finished.add(id);
  };
  for (const id of byId.keys()) visit(id);
}

export function ownershipGuidance(role: string): string {
  if (isReviewRole(role)) {
    return "You are evidence-only. You may write only one report inside reviews/ and must not edit application code.";
  }
  switch (implementationDomainOf(role)) {
    case "frontend":
      return "You own user-facing files such as index.html, styles.css, script.js, src/components/**, and src/app/**. Do not modify api/, server/, database/, backend/, infrastructure, or deployment files.";
    case "authentication":
      return "You own only auth/**, lib/auth/**, and tests/auth/**. Do not modify frontend, API, database, infrastructure, or deployment files.";
    case "database":
      return "You own only database/**, db/**, prisma/**, migrations/**, and tests/database/**. Do not modify frontend, API, authentication, infrastructure, or deployment files.";
    case "backend":
      return "You own only api/**, server/**, backend/**, lib/server/**, tests/api/**, package.json, and .env.example. Do not modify frontend, authentication, database, infrastructure, or deployment files.";
    case "devops":
      return "You own only infra/**, deploy/**, .github/**, and docker/**. Do not modify application source, authentication, API, database, or frontend files.";
    case "full-stack":
    case undefined:
      return "Modify only files needed for your owned work package. Do not modify a file owned by another specialist.";
  }
}

const ownedPaths: Readonly<
  Partial<Record<ImplementationDomain, { readonly allowed: RegExp; readonly message: string }>>
> = {
  authentication: {
    allowed: /^(?:auth|lib\/auth|tests\/auth)(?:\/|$)/iu,
    message: "The authentication assignment attempted to modify a path owned by another specialist.",
  },
  database: {
    allowed: /^(?:database|db|prisma|migrations|tests\/database)(?:\/|$)/iu,
    message: "The database assignment attempted to modify a path owned by another specialist.",
  },
  backend: {
    allowed: /^(?:api|server|backend|lib\/server|tests\/api)(?:\/|$)|^(?:package\.json|\.env\.example)$/iu,
    message: "The backend assignment attempted to modify a frontend-owned or shared path.",
  },
  devops: {
    allowed: /^(?:infra|deploy|\.github|docker)(?:\/|$)/iu,
    message: "The infrastructure assignment attempted to modify application-owned files.",
  },
};

/**
 * Coding-agent CLIs read hooks, MCP servers and permissions from these files. An agent that
 * could change them would decide what the next agent, or the operator's own one, executes.
 */
const agentToolSettings =
  /(?:^|\/)(?:\.claude\/(?:settings[^/]*\.json|hooks\/.+)|\.mcp\.json|\.(?:codex|gemini|qwen|opencode|cursor|antigravity|grok)\/(?!rules\/|skills\/).+|opencode\.jsonc?|\.aider\.conf\.ya?ml|\.github\/(?:hooks|copilot)\/.+)$/iu;

export function validateProposalPolicy(input: {
  readonly role: string;
  readonly proposal: AgentPatchProposal;
  readonly productContract: ProductContract | undefined;
  /** "existing" repositories have their own layout, so the generated-project folder rules do not apply. */
  readonly project?: "generated" | "existing";
  /** Every path the agent touched. The proposal itself leaves out binary and very large files. */
  readonly changedPaths?: readonly string[];
}): readonly string[] {
  const errors: string[] = [];
  const paths = [
    ...input.proposal.files.map((file) => file.path),
    ...(input.proposal.deletedPaths ?? []),
    ...(input.changedPaths ?? []),
  ].map((path) => path.replaceAll("\\", "/"));
  const toolSettings = paths.find((path) => agentToolSettings.test(path));
  if (toolSettings !== undefined) {
    errors.push(`${toolSettings} holds settings of an agent tool, which can start commands on this machine. Only the operator may change it.`);
  }

  if (isReviewRole(input.role)) {
    if (paths.some((path) => !path.startsWith("reviews/"))) {
      errors.push("Review and QA specialists may write evidence reports only under reviews/.");
    }
    if (input.proposal.verification === undefined) {
      errors.push("Review and QA specialists must return a structured verification verdict with their evidence report.");
    }
    return errors;
  }
  if (input.project === "existing") return errors;

  const domain = implementationDomainOf(input.role);
  if (domain === "frontend" && paths.some((path) => /^(?:api|server|database|backend|infra|deploy)(?:\/|$)/iu.test(path))) {
    errors.push("The frontend assignment attempted to modify a backend-owned path.");
  }
  const owned = domain === undefined ? undefined : ownedPaths[domain];
  if (owned !== undefined && paths.some((path) => !owned.allowed.test(path))) errors.push(owned.message);

  if (input.productContract !== undefined && (domain === "frontend" || domain === "full-stack")) {
    errors.push(...validateProductContract(input.proposal, input.productContract));
  }
  return errors;
}

function validateProductContract(
  proposal: AgentPatchProposal,
  contract: ProductContract,
): readonly string[] {
  const markup = proposal.files
    .filter((file) => /\.(?:html|tsx|jsx)$/iu.test(file.path))
    .map((file) => file.content);
  if (markup.length === 0) {
    return ["The Sisyphus user-facing assignment must include an HTML, TSX, or JSX view for deterministic branding checks."];
  }

  const content = markup.join("\n");
  const errors: string[] = [];
  if (!new RegExp(`\\b${contract.productName}\\b`, "iu").test(content)) {
    errors.push(`The visible product name ${contract.productName} is required.`);
  }
  if (!/<title[^>]*>[^<]*Sisyphus/iu.test(content)) {
    errors.push("The user-facing document title must include Sisyphus.");
  }
  if (!/<main\b[^>]*>[\s\S]*?<h1[^>]*>[\s\S]*?Sisyphus/iu.test(content)) {
    errors.push("The main page content must include a primary visible heading with Sisyphus; a header-only label is not sufficient.");
  }
  if (!/(?:AI\s+Engineering\s+HR|agent\s+workforce|engineering\s+workforce)/iu.test(content)) {
    errors.push("The page must explain the AI Engineering HR or agent-workforce concept.");
  }
  for (const placeholder of contract.forbiddenPlaceholderTerms) {
    if (content.includes(placeholder)) {
      errors.push(`Generic placeholder copy is not allowed: ${placeholder}.`);
    }
  }
  return errors;
}
