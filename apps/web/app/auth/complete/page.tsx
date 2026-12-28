import { hostedSupabaseAccess } from "../../../lib/hosted-session";
import { ConnectionGuidance } from "../../AccessPanel";
import { CompleteAuthentication } from "./CompleteAuthentication";

export const dynamic = "force-dynamic";

export default function CompleteAuthenticationPage() {
  const access = hostedSupabaseAccess();
  return access.kind === "configured" ? (
    <CompleteAuthentication supabaseSettings={access.supabase} />
  ) : (
    <ConnectionGuidance kind={access.kind} />
  );
}
