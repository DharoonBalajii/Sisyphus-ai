import { config } from "zod/v4/core";

// Zod tests whether it may compile validators with `new Function`. The Content
// Security Policy forbids that, and browsers report even the test as a violation.
config({ jitless: true });
