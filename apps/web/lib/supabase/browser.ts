"use client";

import { createBrowserClient } from "@supabase/ssr";

export type SupabaseBrowserSettings = {
  readonly projectUrl: string;
  readonly publishableKey: string;
};

// The server passes these settings with each request. Reading them from the
// client bundle would freeze whatever was set when the bundle was built.
export function createSupabaseBrowserClient(settings: SupabaseBrowserSettings) {
  return createBrowserClient(settings.projectUrl, settings.publishableKey);
}
