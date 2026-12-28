export interface GraphNode {
  readonly id: string;
  readonly dependsOn: readonly string[];
}

export type NodeOutcome<T> =
  | { readonly kind: "completed"; readonly value: T }
  | { readonly kind: "failed"; readonly error: unknown }
  | { readonly kind: "skipped"; readonly because: string };

/**
 * Starts each node as soon as its own dependencies finish, instead of waiting for a whole
 * wave. When slots are scarce, the node with the longest chain behind it goes first.
 * A failure skips only the work that needed it; independent work still completes.
 */
export async function runDependencyGraph<T>(input: {
  readonly nodes: readonly GraphNode[];
  readonly concurrency: number;
  readonly run: (id: string) => Promise<T>;
}): Promise<ReadonlyMap<string, NodeOutcome<T>>> {
  const known = new Set(input.nodes.map((node) => node.id));
  for (const node of input.nodes) {
    const missing = node.dependsOn.find((dependency) => !known.has(dependency));
    if (missing !== undefined) throw new Error(`${node.id} depends on the unknown node ${missing}.`);
  }
  const depth = chainDepths(input.nodes);
  const outcomes = new Map<string, NodeOutcome<T>>();
  const waiting = new Map(input.nodes.map((node) => [node.id, node]));
  const running = new Set<Promise<void>>();
  const concurrency = Math.max(1, Math.floor(input.concurrency));

  while (waiting.size > 0 || running.size > 0) {
    let skipped = true;
    while (skipped) {
      skipped = false;
      for (const node of waiting.values()) {
        const broken = node.dependsOn.find((dependency) => {
          const outcome = outcomes.get(dependency);
          return outcome !== undefined && outcome.kind !== "completed";
        });
        if (broken === undefined) continue;
        outcomes.set(node.id, { kind: "skipped", because: broken });
        waiting.delete(node.id);
        skipped = true;
      }
    }
    const ready = [...waiting.values()]
      .filter((node) => node.dependsOn.every((dependency) => outcomes.has(dependency)))
      .sort((left, right) => (depth.get(right.id) ?? 0) - (depth.get(left.id) ?? 0));
    for (const node of ready.slice(0, concurrency - running.size)) {
      waiting.delete(node.id);
      const job: Promise<void> = (async () => input.run(node.id))()
        .then(
          (value) => { outcomes.set(node.id, { kind: "completed", value }); },
          (error: unknown) => { outcomes.set(node.id, { kind: "failed", error }); },
        )
        .finally(() => { running.delete(job); });
      running.add(job);
    }
    if (running.size > 0) await Promise.race(running);
  }
  return outcomes;
}

function chainDepths(nodes: readonly GraphNode[]): ReadonlyMap<string, number> {
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      dependents.set(dependency, [...(dependents.get(dependency) ?? []), node.id]);
    }
  }
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (id: string): number => {
    const done = depths.get(id);
    if (done !== undefined) return done;
    if (visiting.has(id)) throw new Error(`The work graph has a cycle through ${id}.`);
    visiting.add(id);
    const depth = 1 + Math.max(0, ...(dependents.get(id) ?? []).map(visit));
    visiting.delete(id);
    depths.set(id, depth);
    return depth;
  };
  for (const node of nodes) visit(node.id);
  return depths;
}

/** Runs jobs one at a time in call order. A failed job does not stop the ones after it. */
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();

  public run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(job, job);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}
