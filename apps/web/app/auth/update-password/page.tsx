import { hostedSupabaseAccess } from "../../../lib/hosted-session";
import { ConnectionGuidance } from "../../AccessPanel";
import { UpdatePasswordForm } from "./UpdatePasswordForm";

export const dynamic = "force-dynamic";

export default function UpdatePasswordPage() {
  const access = hostedSupabaseAccess();
  return access.kind === "configured" ? (
    <UpdatePasswordForm supabaseSettings={access.supabase} />
  ) : (
    <ConnectionGuidance kind={access.kind} />
  );
}
