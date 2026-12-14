const MASK = "[REDACTED]";

const field = "(?:[a-z][a-z0-9]*(?:_|-))*(?:api[_-]?key|aws[_-]?secret[_-]?access[_-]?key|"
  + "private[_-]?key|(?:access|refresh|session|auth|bot)?[_-]?token|(?:client|api)?[_-]?secret|password|passwd)";
const secretField = new RegExp("^" + field + "$", "i");
const assignmentKey = /(?<![\w.$/\\-])("[\w-]+"|'[\w-]+'|[\w-]+)[ \t]*[:=][ \t]*/g;
const assignmentValue = /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\[REDACTED\]|[^\s"'\x60,;&<>\]})]+/y;

const tokenPatterns = [
  "sk-ant-[a-zA-Z0-9_-]{20,}",
  "sk-[a-zA-Z0-9_-]{20,}",
  "gh[opusr]_[a-zA-Z0-9]{30,}", "github_pat_[a-zA-Z0-9_]{30,}",
  "(?:AKIA|ASIA)[A-Z0-9]{16}",
  "(?:xox[bpe]|xapp)-[a-zA-Z0-9_-]{12,}",
  "eyJ[a-zA-Z0-9_-]{5,}\\.[a-zA-Z0-9_-]+\\.[a-zA-Z0-9_-]+",
  "AIza[a-zA-Z0-9_-]{35}", "(?:sk|rk)_live_[a-zA-Z0-9]{16,}",
  "npm_[a-zA-Z0-9]{20,}", "glpat-[a-zA-Z0-9_-]{20,}", "hf_[a-zA-Z0-9]{24,}",
  "[0-9]{6,12}:[a-zA-Z0-9_-]{35}",
];

// A trailing sentence period is allowed. Dot-separated names, paths and email components are protected.
function wholeToken(patterns: readonly string[]): RegExp {
  return new RegExp("(?<![\\w.$@%/\\\\+-])(?:" + patterns.join("|") + ")(?![\\w$@%/\\\\+-]|\\.[\\w-])", "g");
}

const knownToken = wholeToken(tokenPatterns);
const privateKey = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g;
const urlScheme = String.raw`(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/`;
const urlLogin = new RegExp("(" + urlScheme + String.raw`)[^\s/:?@#<>"']+:[^\s/?@#<>"']*@`, "gi");
const authorization = /((?:\bauthorization[ \t]*:[ \t]*(?:basic|bearer)|(?<![\w./@-])bearer)[ \t]+)([A-Za-z0-9_~+./-]+=*)(?![\w:/@-])/gi;
const url = new RegExp(urlScheme + String.raw`[^\s<>"'\x60]+`, "gi");
const reference = /^(?:\$[\w{]|(?:process\.env|import\.meta\.env|env|ENV|os\.environ)[.\[]|[a-z][a-z0-9+.-]*:\/\/|(?:\.{0,2}|~)[/\\]|[a-z]:[\\/])/i;

function maskValue(match: string, prefix: string, value: string): string {
  const quote = value[0];
  const quoted = quote === '"' || quote === "'";
  const unquoted = quoted ? value.slice(1, -1) : value;
  if (!unquoted || unquoted === MASK || reference.test(unquoted)) return match;
  return prefix + (quoted ? quote + MASK + quote : MASK);
}

function maskAssignments(text: string): string {
  let from = 0;
  const parts: string[] = [];
  for (const match of text.matchAll(assignmentKey)) {
    if (match.index < from) continue;
    const [prefix, key] = match;
    if (!key || !secretField.test(key.replace(/^["']|["']$|^--/g, ""))) continue;
    assignmentValue.lastIndex = match.index + prefix.length;
    const value = assignmentValue.exec(text)?.[0];
    if (value === undefined) continue;
    parts.push(text.slice(from, match.index), maskValue(prefix + value, prefix, value));
    from = match.index + prefix.length + value.length;
  }
  return parts.join("") + text.slice(from);
}

function maskAuthorization(match: string, prefix: string, candidate: string): string {
  const punctuation = candidate.endsWith(".") ? "." : "";
  const token = punctuation ? candidate.slice(0, -1) : candidate;
  if (!/^authorization/i.test(prefix) && (token.length < 8 || reference.test(token)
    || (/^[\w-]+(?:\.[\w-]+)+$/.test(token) && !token.startsWith("eyJ")))) return match;
  return prefix + MASK + punctuation;
}

export function redactText(text: string, secrets: readonly string[] = []): string {
  const explicit = maskAssignments(text.replace(privateKey, MASK).replace(urlLogin, "$1" + MASK + "@")
    .replace(authorization, maskAuthorization));
  const literals = secrets.filter(Boolean).toSorted((a, b) => b.length - a.length)
    .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const configured = literals.length ? wholeToken(literals) : null;
  const maskTokens = (part: string) => {
    const masked = part.replace(knownToken, MASK);
    return configured ? masked.replace(configured, MASK) : masked;
  };
  // URL credentials and named parameters have already been handled above.
  const { result, from } = [...explicit.matchAll(url)].reduce(
    ({ result, from }, match) => ({
      result: result + maskTokens(explicit.slice(from, match.index)) + match[0],
      from: match.index + match[0].length,
    }), { result: "", from: 0 },
  );
  return result + maskTokens(explicit.slice(from));
}

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export function redactJson(value: JsonValue, secrets: readonly string[] = []): JsonValue {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((part: JsonValue) => redactJson(part, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, fieldValue]) => [
      redactText(key, secrets),
      (secretField.test(key) || /^authorization$/i.test(key)) && fieldValue !== null && fieldValue !== ""
        ? MASK : redactJson(fieldValue, secrets),
    ]));
  }
  return value;
}

