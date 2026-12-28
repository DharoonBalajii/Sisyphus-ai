import type { ReactNode } from "react";

export function AccessPanel({
  announceChanges = false,
  title,
  children,
}: {
  announceChanges?: boolean;
  title: string;
  children: ReactNode;
}) {
  return (
    <main className="access-page">
      <section
        className="access-card"
        {...(announceChanges ? { "aria-live": "polite" as const } : {})}
      >
        <div className="access-brand">
          <span className="sisyphus-logo access-logo" aria-hidden="true" />
          <span>Sisyphus</span>
        </div>
        <h1>{title}</h1>
        <div className="access-copy">{children}</div>
      </section>
    </main>
  );
}

export function ConnectionGuidance({ kind }: { kind: "misconfigured" | "setup" }) {
  switch (kind) {
    case "setup":
      return (
        <AccessPanel title="Connect the live control plane">
          Set the API URL, public origin, Supabase project URL, and publishable
          key. Sisyphus does not load sample records when authentication or the
          backend is disconnected.
        </AccessPanel>
      );
    case "misconfigured":
      return (
        <AccessPanel title="Hosted authentication is misconfigured">
          Set the API URL, public origin, Supabase project URL, and publishable key
          together. The dashboard will not start a partial authentication setup.
        </AccessPanel>
      );
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}
