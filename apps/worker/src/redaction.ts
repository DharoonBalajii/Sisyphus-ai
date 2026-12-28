interface RedactEvidenceInput {
  readonly source: string;
  readonly maximumCharacters: number;
}

export const REDACTION_RULESET_VERSION = "sisyphus-local-v2";

export interface RedactedEvidence {
  readonly text: string;
  readonly redactions: number;
  readonly clipped: boolean;
}

interface RedactionRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

const MARKER = "[redacted]";
const NOT_REDACTED = String.raw`(?!\[redacted\])`;

// Evidence is redacted after JSON serialization, so a quote can carry any number of
// backslashes and a line break is usually the two characters "\\n". A plain \b would treat
// the "n" as part of the next word and miss a secret at the start of a line.
//
// The source is untrusted agent output on the hook path, so every repetition that can fail
// after it has scanned text is bounded. Unbounded ones made matching quadratic.
const SPACES = String.raw`\s{0,32}`;
const ESCAPES = String.raw`(?<!\\)\\{0,32}`;
const QUOTE = String.raw`\\{0,32}["'\x60]`;
const QUOTED_VALUE = String.raw`[\s\S]{0,2048}?`;
const LINE_START = String.raw`(?<=\\[nrtbf])`;
const WORD_START = String.raw`(?:(?<![A-Za-z0-9_])|${LINE_START})`;
const NAME_START = String.raw`(?:(?<![A-Za-z0-9_.-])|${LINE_START})`;
const BARE_VALUE = String.raw`[^\s"'\x60\\]`;

const SECRET_NAME = String.raw`[A-Za-z0-9_.-]{0,128}(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|(?:private|secret|signing|encryption|evidence)[_-]?key|token|secret|passwd|password|passphrase|credentials?)`;
const ENVIRONMENT_KEY_NAME = String.raw`[A-Z][A-Z0-9_]{0,127}_(?:KEY|PAT)`;

function assignmentRules(name: string, flags: "gu" | "giu"): readonly RedactionRule[] {
  return [
    {
      // "name": "value", closed by a quote at the same escape depth.
      pattern: new RegExp(
        String.raw`(${ESCAPES})(["'])(${name})\1\2(${SPACES}[:=]${SPACES})(\\{0,32})(["'])(?!\5\6)(?!\[redacted\]\5\6)${QUOTED_VALUE}(?<!\\)\5\6`,
        flags,
      ),
      replacement: `$1$2$3$1$2$4$5$6${MARKER}$5$6`,
    },
    {
      // The same shape cut off before its closing quote.
      pattern: new RegExp(
        String.raw`(${ESCAPES})(["'])(${name})\1\2(${SPACES}[:=]${SPACES})(\\{0,32})(["'])(?!\5\6)${NOT_REDACTED}${BARE_VALUE}*`,
        flags,
      ),
      replacement: `$1$2$3$1$2$4$5$6${MARKER}`,
    },
    {
      pattern: new RegExp(
        String.raw`${NAME_START}(${name}${SPACES}[:=]${SPACES})(\\{0,32})(["'\x60])(?!\2\3)${QUOTED_VALUE}(?<!\\)\2\3`,
        flags,
      ),
      replacement: `$1${MARKER}`,
    },
    {
      pattern: new RegExp(
        String.raw`${NAME_START}(${name}${SPACES}=${SPACES})${NOT_REDACTED}(?:${QUOTE})?${BARE_VALUE}+`,
        flags,
      ),
      replacement: `$1${MARKER}`,
    },
    {
      // "password: string" is prose or a type; a long or numeric value is a credential.
      pattern: new RegExp(
        String.raw`${NAME_START}(${name}${SPACES}:${SPACES})${NOT_REDACTED}(?=\S{8}|\S{0,7}\d)(?:${QUOTE})?${BARE_VALUE}+`,
        flags,
      ),
      replacement: `$1${MARKER}`,
    },
  ];
}

const VENDOR_CREDENTIAL = String.raw`${WORD_START}(?:${[
  "sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}",
  "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}",
  "whsec_[A-Za-z0-9+/=]{16,}",
  "gh[pousr]_[A-Za-z0-9]{20,}",
  "github_pat_[A-Za-z0-9_]{20,}",
  "gl(?:pat|dt|rt|ptt|ft|soat)-[A-Za-z0-9_.-]{16,}",
  "xox[abeoprs]-[A-Za-z0-9-]{10,}",
  "xapp-[A-Za-z0-9-]{10,}",
  "(?:AKIA|ASIA)[A-Z0-9]{16}",
  "AIza[A-Za-z0-9_-]{30,}",
  "ya29[.][A-Za-z0-9_-]{20,}",
  "npm_[A-Za-z0-9]{30,}",
  "hf_[A-Za-z0-9]{30,}",
  "pypi-[A-Za-z0-9_-]{40,}",
  "SG[.][A-Za-z0-9_-]{16,256}[.][A-Za-z0-9_-]{16,}",
  "eyJ[A-Za-z0-9_-]{10,2048}[.][A-Za-z0-9_-]{10,}(?:[.][A-Za-z0-9_-]+)?",
].join("|")})`;

const PRIVATE_KEY_HEADER = String.raw`-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?-----`;
const BEARER_HEADER = String.raw`Authorization${SPACES}:${SPACES}Bearer\s{1,32}${NOT_REDACTED}`;

// The control plane rejects a whole upload batch when one string matches its credential
// screen, so every shape it screens for must be gone before a record is queued.
const controlPlaneScreenRules: readonly RedactionRule[] = [
  {
    pattern: /\b(Bearer\s{1,32})(?!\[redacted\])[A-Za-z0-9._~-]{20,}/giu,
    replacement: `$1${MARKER}`,
  },
  {
    pattern:
      /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s:/]{1,256}:[^\s@]{1,2048}@/giu,
    replacement: `${MARKER}@`,
  },
  {
    pattern:
      /\b((?:password|passwd|secret|api[_-]?key|access[_-]?token)\s{0,32}[:=]\s{0,32})(?!\[redacted\])\S{8,}/giu,
    replacement: `$1${MARKER}`,
  },
];

const secretRules: readonly RedactionRule[] = [
  {
    pattern: new RegExp(
      String.raw`${PRIVATE_KEY_HEADER}(?:(?!-----)[\s\S])*-----END [A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?-----`,
      "gu",
    ),
    replacement: MARKER,
  },
  {
    // A clipped transcript can lose the END line; the key body is still secret.
    pattern: new RegExp(
      String.raw`${PRIVATE_KEY_HEADER}(?:\\+[nr]|[A-Za-z0-9+/=:,\s-])*`,
      "gu",
    ),
    replacement: MARKER,
  },
  {
    pattern: new RegExp(
      String.raw`((?:Proxy-)?Authorization(?:${QUOTE})?${SPACES}[:=]${SPACES}(?:${QUOTE})?(?:Bearer|Basic|Token|Digest|ApiKey|Negotiate|AWS4-HMAC-SHA256)\s{1,32})${NOT_REDACTED}(?=\S)(?:${QUOTE})?${BARE_VALUE}*`,
      "giu",
    ),
    replacement: `$1${MARKER}`,
  },
  {
    pattern: new RegExp(
      String.raw`((?:Proxy-)?Authorization(?:${QUOTE})?${SPACES}[:=]${SPACES}(?:${QUOTE})?)${NOT_REDACTED}[A-Za-z0-9._~+/=-]{16,}`,
      "giu",
    ),
    replacement: `$1${MARKER}`,
  },
  {
    pattern: new RegExp(
      String.raw`${WORD_START}((?:Set-)?Cookie${SPACES}:${SPACES})${NOT_REDACTED}[^\r\n"'\x60\\]+`,
      "giu",
    ),
    replacement: `$1${MARKER}`,
  },
  ...assignmentRules(SECRET_NAME, "giu"),
  ...assignmentRules(ENVIRONMENT_KEY_NAME, "gu"),
  {
    pattern: new RegExp(
      String.raw`((?<![A-Za-z0-9])--${SECRET_NAME}\s{1,32})(?!-)${NOT_REDACTED}(?:${QUOTE})?${BARE_VALUE}+`,
      "giu",
    ),
    replacement: `$1${MARKER}`,
  },
  {
    pattern: new RegExp(
      String.raw`(\s(?:-u|--user)(?:\s{1,32}|=)(?:${QUOTE})?)[^\s:"'\x60\\]{1,256}:${BARE_VALUE}+`,
      "gu",
    ),
    replacement: `$1${MARKER}`,
  },
  {
    pattern: new RegExp(
      String.raw`${WORD_START}([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s:/@"'\x60\\]{0,256}:[^\s/@"'\x60\\]{1,2048}@`,
      "giu",
    ),
    replacement: `$1${MARKER}@`,
  },
  { pattern: new RegExp(VENDOR_CREDENTIAL, "gu"), replacement: MARKER },
  ...controlPlaneScreenRules,
];

const unsafeCredentialPatterns: readonly RegExp[] = [
  new RegExp(VENDOR_CREDENTIAL, "u"),
  new RegExp(String.raw`${BEARER_HEADER}\S+`, "iu"),
  new RegExp(PRIVATE_KEY_HEADER, "u"),
  /\\?"[A-Za-z0-9_.-]{0,128}(?:api[_-]?key|token|secret|password|credential)\\?"\s{0,32}:\s{0,32}\\?"(?!\[redacted\])[^"\\]+/iu,
  ...controlPlaneScreenRules.map(
    ({ pattern }) => new RegExp(pattern.source, pattern.flags.replace("g", "")),
  ),
];

export class RedactionFailureError extends Error {
  public constructor() {
    super("Evidence still contains a credential-shaped value after redaction.");
    this.name = "RedactionFailureError";
  }
}

// A marker cut in half ("[redacte") no longer reads as redacted to the control plane.
function withoutPartialMarker(text: string): string {
  for (let length = MARKER.length - 1; length > 0; length -= 1) {
    if (text.endsWith(MARKER.slice(0, length))) return text.slice(0, -length);
  }
  return text;
}

export function redactEvidence(input: RedactEvidenceInput): RedactedEvidence {
  if (!Number.isSafeInteger(input.maximumCharacters) || input.maximumCharacters <= 0) {
    throw new Error("maximumCharacters must be a positive integer.");
  }

  let text = input.source;
  let redactions = 0;
  for (const rule of secretRules) {
    redactions += Array.from(text.matchAll(rule.pattern)).length;
    text = text.replace(rule.pattern, rule.replacement);
  }

  if (unsafeCredentialPatterns.some((pattern) => pattern.test(text))) {
    throw new RedactionFailureError();
  }

  // A code point takes at most two code units, so this window always holds enough text.
  const characters = Array.from(text.slice(0, (input.maximumCharacters + 1) * 2));
  if (characters.length <= input.maximumCharacters) {
    return { text, redactions, clipped: false };
  }

  const suffix = " …";
  const suffixLength = Array.from(suffix).length;
  const prefix = withoutPartialMarker(
    characters.slice(0, Math.max(0, input.maximumCharacters - suffixLength)).join(""),
  ).trimEnd();
  return {
    text:
      prefix.length === 0
        ? Array.from("…").slice(0, input.maximumCharacters).join("")
        : `${prefix}${suffix}`,
    redactions,
    clipped: true,
  };
}

export const WITHHELD_EVIDENCE = "[withheld: local redaction failed]";

// Local supervision must not depend on redaction: only the text that would leave the device does.
export function redactEvidenceOrWithhold(input: RedactEvidenceInput): string {
  try {
    return redactEvidence(input).text;
  } catch (error: unknown) {
    if (error instanceof RedactionFailureError) return WITHHELD_EVIDENCE;
    throw error;
  }
}
