import { expect, test } from "bun:test";

async function redactor() {
  const module = import("../../src/core/redact.ts");
  await expect(module).resolves.toBeDefined();
  return (await module).redactText;
}

const long = "A7bcD8efG9hiJ0klM1noP2qrS3tuV4wx";
const credentials = [
  "sk-" + long, "sk-proj-" + long, "sk-ant-api03-" + long,
  ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"].map((prefix) => prefix + long),
  "AKIA0123456789ABCDEF", "ASIA0123456789ABCDEF",
  ...["xoxb-", "xoxp-", "xoxe-", "xapp-"].map((prefix) => prefix + "1-23456-" + long),
  "AIza" + long.padEnd(35, "x"), "sk_live_" + long, "rk_live_" + long,
  "npm_" + long, "glpat-" + long, "hf_" + long,
  "123456789:" + long.padEnd(35, "x"),
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.anExampleSignature_123",
];

for (const [index, credential] of credentials.entries()) {
  test("redacts a standalone credential family #" + (index + 1), async () => {
    const redactText = await redactor();
    expect(redactText("sent (" + credential + "), received")).toBe("sent ([REDACTED]), received");
    expect(redactText("发现" + credential + "结束")).toBe("发现[REDACTED]结束");
  });
}

test("redacts bearer headers, all private key blocks and URL login credentials", async () => {
  const redactText = await redactor();
  expect(redactText("Authorization: bEaReR abcdef+/_-123=\nAuthorization: Basic dGVzdDp0ZXN0"))
    .toBe("Authorization: bEaReR [REDACTED]\nAuthorization: Basic [REDACTED]");
  for (const format of ["PRIVATE KEY", "OPENSSH PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "ENCRYPTED PRIVATE KEY"]) {
    expect(redactText("before\n-----BEGIN " + format + "-----\nPRIVATE_BODY\n-----END " + format + "-----\nafter"))
      .toBe("before\n[REDACTED]\nafter");
  }
  expect(redactText("https://alice:pa%40ss@example.com/path ssh://git@example.com/repo"))
    .toBe("https://[REDACTED]@example.com/path ssh://git@example.com/repo");
});

test("redacts explicit assignments, quoted JSON values and configured secrets idempotently", async () => {
  const redactText = await redactor();
  const message = 'API_KEY="with a space" secret: example-123 &token=queryvalue OPENAI_API_KEY=abcdefg password=123 ' +
    '{"client_secret":"hello\\\"world","accessToken":"abc"} [custom-password]';
  const expected = 'API_KEY="[REDACTED]" secret: [REDACTED] &token=[REDACTED] OPENAI_API_KEY=[REDACTED] password=[REDACTED] ' +
    '{"client_secret":"[REDACTED]","accessToken":"[REDACTED]"} [[REDACTED]]';
  const secrets = ["custom-password", ""];
  expect(redactText(message, secrets)).toBe(expected);
  expect(redactText(expected, secrets)).toBe(expected);
  expect(redactText("custom-password@example.com custom-passwordish", secrets)).toBe("custom-password@example.com custom-passwordish");
});

test("preserves emails, URLs, domains, paths and identifiers with similar substrings", async () => {
  const redactText = await redactor();
  const key = "ghp_" + long;
  const text = ["alice@example.com", key + "@example.com", "ops@" + key + ".example.com",
    "https://example.com/" + key + "?next=/src/file.ts", "https://" + key + ".example.com/",
    key + ".example.com", key + ".ts", "/Users/dev/" + key, "./" + key, "src/" + key,
    "C:\\work\\" + key + ".txt", "my_" + key, "prefix-sk-" + long, "object." + key, "$" + key,
    "let myToken = value", 'api_key="process.env.API_KEY"', "https://example.org/?free=ordinary", "sk-short",
  ].join("\n");
  expect(redactText(text)).toBe(text);
  expect(redactText(key + ". next sentence")).toBe("[REDACTED]. next sentence");
  expect(redactText("normal prose in French, 日本語邮件, and sk-short")).toBe("normal prose in French, 日本語邮件, and sk-short");
});

test("handles bearer syntax without rewriting URLs, paths, domains and prose after the word bearer", async () => {
  const redactText = await redactor();
  const ordinary = "Bearer https://example.com/sso, Bearer cache.example.com, Bearer /usr/local/file.ts, bearer of a message";
  expect(redactText(ordinary)).toBe(ordinary);
  expect(redactText("Use Bearer abcdef123456. or Authorization: Bearer opaque"))
    .toBe("Use Bearer [REDACTED]. or Authorization: Bearer [REDACTED]");
  expect(redactText("Authorization: Bearer opaque.part.signature\nrequest --api-key=sample-value"))
    .toBe("Authorization: Bearer [REDACTED]\nrequest --api-key=[REDACTED]");
});
