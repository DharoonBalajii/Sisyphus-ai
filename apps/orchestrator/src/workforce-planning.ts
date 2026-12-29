import { WorkforcePlanSchema, type WorkforcePlan } from "@sisyphus/ui/contracts";
import type { PlanInput } from "./specialist-client.js";
import {
  deriveProductContract,
  validateDependencies,
  validateWorkforceShape,
  WorkforceShapeError,
} from "./workforce-policy.js";

export { WorkforcePlanSchema, type WorkforcePlan };

/** Reads the first complete JSON object, so a code fence or a sentence around it does not waste an attempt. */
export function parseJsonDocument(content: string): unknown {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through and look for an object inside the text.
  }
  for (let start = trimmed.indexOf("{"); start >= 0; start = trimmed.indexOf("{", start + 1)) {
    const end = objectEnd(trimmed, start);
    if (end === undefined) continue;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      // Not JSON from this brace. Try the next one.
    }
  }
  throw new Error("The agent returned a response that was not valid JSON.");
}

function objectEnd(text: string, start: number): number | undefined {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === "\\") index += 1;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

export function parseWorkforcePlan(input: {
  readonly content: unknown;
  readonly maxAgents: number;
  readonly project: PlanInput["project"];
}): WorkforcePlan {
  const plan = WorkforcePlanSchema.parse(input.content);
  if (plan.requirements.length > input.maxAgents) {
    throw new WorkforceShapeError(`The planner exceeded the configured ${input.maxAgents}-agent limit.`);
  }
  // Two owners in one domain collide in a new project. In an existing one they can work in sequence.
  if (input.project === "generated") validateWorkforceShape(plan.requirements);
  validateDependencies(plan.requirements);
  return plan;
}

const dependencyRule =
  "Add dependsOn to a requirement only when it needs files another implementation requirement produces, for example a backend that uses a database schema. Requirements without dependsOn run at the same time, so keep dependencies few and never circular. Review requirements never need dependsOn.";
const difficultyRule =
  "Set difficulty to easy for a small change whose solution is obvious, hard for work that needs careful design or touches many parts at once, and normal for everything else. It decides how strong a model gets the work, so do not call everything hard.";

export function planningInstructions(input: PlanInput, maxAgents: number): string {
  return input.project === "existing"
    ? existingProjectInstructions(maxAgents)
    : generatedProjectInstructions(input, maxAgents);
}

function existingProjectInstructions(maxAgents: number): string {
  return [
    "You are the Sisyphus engineering HR planner for an existing code repository.",
    "Return only a JSON object, never Markdown.",
    'Use this exact JSON shape: {"specification":"one concise sentence","requirements":[{"id":"REQ-01","title":"short requirement title","acceptanceCriteria":["verifiable criterion"],"specialistRole":"backend","difficulty":"easy","dependsOn":[]}]}.',
    `Create no more than ${maxAgents} requirements, and only as many as the change needs. Every requirement goes to a new agent that has to read the project from the start, which costs time and money.`,
    "What one developer would finish in one sitting is one requirement. The agent that changes code also writes the tests and the documentation for it, so never make a requirement for the tests or the documentation of another one. A few small files that use each other, such as a function, the page that shows its result and the route that serves it, are also one requirement.",
    "Split for one reason only: large parts that can be built at the same time, or that are too much for one agent. Steps that have to follow each other in one module, such as reading a formula and then calculating it, stay together, because a second agent would not know what the first one understood.",
    "Split work so that requirements running at the same time do not edit the same files. When two must change the same part of a file, make one depend on the other. Each adding its own line to a shared list, such as routes or exports, is fine without a dependency.",
    dependencyRule,
    difficultyRule,
    "Copy names, fields, formats, limits and texts from the request into the criteria without changing them, and never invent one that it leaves open: say that it is open. When two requirements exchange data in a form that the request leaves open, describe the same form in both.",
    "Every acceptance criterion must be checkable by reading the code or running the project's tests. Follow the conventions already used in the repository.",
    "Roles are lower-case words separated by single spaces or hyphens. The role decides whether the agent may change files: end it in engineer, developer or writer for every package that changes something, also when the request is only about tests or documentation, for example test engineer or documentation writer. The project's tests run on the finished work in any case. Add one role that only judges it, ending in reviewer or tester, only when a mistake that tests can miss would do real harm: sign-in, permissions, payments, personal data, deleting or migrating data.",
    "Do not include shell commands, credentials, chain-of-thought, or implementation code.",
  ].join(" ");
}

function generatedProjectInstructions(input: PlanInput, maxAgents: number): string {
  const productContract = deriveProductContract(input.request);
  return [
    "You are the Sisyphus engineering HR planner.",
    "Return only a JSON object, never Markdown.",
    'Use this exact JSON shape: {"specification":"one concise sentence","requirements":[{"id":"REQ-01","title":"short requirement title","acceptanceCriteria":["verifiable criterion"],"specialistRole":"frontend"}]}.',
    "Every requirement object must include id, title, acceptanceCriteria, and specialistRole using those exact camelCase names. dependsOn and difficulty are optional.",
    dependencyRule,
    difficultyRule,
    `Create no more than ${maxAgents} requirements. Treat each requirement as one complete work package for one specialist with independently verifiable acceptance criteria. Do not hire a role without a meaningful, inspectable contribution.`,
    "Convert the request into a concise specification and independently verifiable requirements.",
    "Choose only specialist roles that are necessary. Roles are lower-case words separated by single spaces or hyphens.",
    "Requirements must use identifiers REQ-01 upward and every acceptance criterion must be testable.",
    "Choose exactly one implementation ownership strategy: either one full-stack specialist, or separate frontend, authentication, backend, database, and infrastructure specialists. Never assign full-stack alongside another implementation owner.",
    "Assign at most one implementation owner per domain. Combine page structure, styling, responsiveness, and client-side interaction into one frontend work package; never create two frontend/UI implementation requirements for the same project.",
    "Advisory and assurance roles such as system architect, product analyst, researcher, design reviewer, QA, tester, security reviewer, accessibility reviewer, performance reviewer, and documentation reviewer are evidence-only. Their work package is to inspect the integrated result and write a report, never application source.",
    `For a multi-layer product, use up to ${maxAgents} meaningful roles across product analysis, architecture, frontend, authentication, backend/API, database, test/QA, security, accessibility, performance, documentation, and infrastructure when the request warrants them. Their acceptance criteria must state what they own or verify.`,
    maxAgents >= 3
      ? "For a simple static page, landing page, or authentication screen, hire one frontend builder plus exactly two relevant assurance specialists chosen from design reviewer, QA tester, and accessibility reviewer. Do not hire a performance reviewer unless the request explicitly asks for performance work. The assurance roles must have explicit source-inspection acceptance criteria for checking the completed build."
      : "Use the available specialists efficiently and keep implementation ownership non-overlapping.",
    productContract === undefined
      ? ""
      : "This is a Sisyphus product request. Include a frontend requirement that makes Sisyphus visible in the page title and primary heading, explains the AI Engineering HR or agent-workforce concept, and rejects generic placeholder copy.",
    "Do not include shell commands, credentials, URLs with embedded secrets, chain-of-thought, or implementation code.",
  ].join(" ");
}

export function fallbackPlanForSimpleWebRequest(
  request: string,
  maxAgents: number,
): WorkforcePlan | undefined {
  const normalizedRequest = request.toLowerCase();
  const asksForWebPage = /\b(?:landing page|web page|website|marketing page|portfolio|auth(?:entication)? page|login page)\b/iu.test(
    normalizedRequest,
  );
  const needsMultiLayerImplementation = /\b(?:backend|database|persistence|api|server|payment|integration)\b/iu.test(
    normalizedRequest,
  );
  if (!asksForWebPage || needsMultiLayerImplementation || maxAgents < 1) return undefined;

  const requirements = [
    {
      id: "REQ-01",
      title: "Build the requested responsive web experience",
      acceptanceCriteria: [
        "Delivers the page requested by the user with the requested brand, product, or purpose visible in the document title and main-page primary heading.",
        "Uses semantic, responsive HTML and accessible interaction patterns.",
        "Implements requested visual interactions or animations with dependency-free client assets when they are requested.",
      ],
      specialistRole: "frontend",
    },
    {
      id: "REQ-02",
      title: "Review visual hierarchy and request fidelity",
      acceptanceCriteria: [
        "Writes a source-inspection report covering visual hierarchy, responsive layout, and whether the result reflects the user request.",
      ],
      specialistRole: "design reviewer",
    },
    {
      id: "REQ-03",
      title: "Review page quality and accessibility",
      acceptanceCriteria: [
        "Writes a source-inspection report covering semantic structure, keyboard access, and core user-flow completeness.",
      ],
      specialistRole: "qa tester",
    },
  ].slice(0, maxAgents);

  return WorkforcePlanSchema.parse({
    specification: "Build and verify a focused, dependency-free web experience that directly satisfies the user request.",
    requirements,
  });
}
