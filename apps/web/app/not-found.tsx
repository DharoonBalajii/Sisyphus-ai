import Link from "next/link";
import { AccessPanel } from "./AccessPanel";

// The Next.js default page needs inline styles, which the Content Security
// Policy does not allow.
export default function NotFoundPage() {
  return (
    <AccessPanel title="Page not found">
      <p>
        This page does not exist. <Link href="/">Return to the dashboard</Link>.
      </p>
    </AccessPanel>
  );
}
