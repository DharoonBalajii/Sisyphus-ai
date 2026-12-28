import type { Metadata } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import "@sisyphus/ui/styles.css";
import "./web.css";

export const metadata: Metadata = {
  title: "Sisyphus AI",
  description: "Build, monitor, and audit work performed by your AI workforce.",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // The Content Security Policy allows only scripts that carry the nonce of this
  // request, so no page can be rendered ahead of time.
  await connection();
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
