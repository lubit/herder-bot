import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export interface HcResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type HcRunner = (binary: string, args: readonly string[]) => Promise<HcResult>;

const terminalName = z.string().min(1).max(512).regex(/^(?!-)[^\u0000-\u001f\u007f]+$/u);
const argsSchema = z.array(z.string().regex(/^[^\x00]*$/u));
const terminalSchema = z.object({
  address: terminalName,
  name: terminalName.nullish(),
  cwd: z.string().nullable().optional(),
  labels: z.record(z.string()).nullable().optional(),
  status: z.union([z.string(), z.object({ state: z.string().optional(), app: z.string().nullish() }).passthrough()]).nullish(),
  foreground: z.object({ name: z.string(), pid: z.number().int().optional() }).passthrough().nullish(),
  identity: z.string().nullish(),
  instance_id: terminalName.nullish(),
  native_session_id: terminalName.nullish(),
  state: z.string().optional(),
  created_ms: z.number().optional(),
  status_ms: z.number().int().safe().nonnegative().nullish(),
  exit_code: z.number().int().nullable().optional(),
}).passthrough();
const listSchema = z.object({ terminals: z.array(terminalSchema) });
const coreSchema = z.object({
  core: z.object({ id: terminalName }), pid: z.number().int().safe().positive(), core_session_id: terminalName.optional(),
});
const errorSchema = z.object({ error: z.object({ kind: z.string() }) });

export type HcTerminal = Readonly<z.infer<typeof terminalSchema>>;
export interface HcCoreSession {
  readonly hostId: string;
  readonly coreSessionId: string;
}

function errorKind(output: string): string | undefined {
  try {
    const value = errorSchema.safeParse(JSON.parse(output));
    return value.success ? value.data.error.kind : undefined;
  } catch {
    return undefined;
  }
}

export class HcCommandError extends Error {
  readonly kind: string | undefined;

  constructor(command: string, result: HcResult) {
    super('hc ' + command + ' exited with status ' + result.exitCode);
    this.name = 'HcCommandError';
    this.kind = errorKind(result.stderr) ?? errorKind(result.stdout);
  }
}

const runProcess: HcRunner = (binary, args) => new Promise((resolve, reject) => {
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.once("error", reject);
  child.once("close", (code) => resolve({ stdout, stderr, exitCode: code ?? 1 }));
});

export class HcClient {
  constructor(
    private readonly runner: HcRunner = runProcess,
    private readonly binary = join(homedir(), ".local", "bin", "hc"),
  ) {}

  async ls(): Promise<readonly HcTerminal[]> {
    return listSchema.parse(await this.readJson(["ls", "--json"])).terminals;
  }

  async get(terminal: string): Promise<HcTerminal> {
    return terminalSchema.parse(await this.readJson(["get", terminalName.parse(terminal), "--json"]));
  }

  run(args: readonly string[]): Promise<HcResult> {
    return this.runner(this.binary, ["run", ...argsSchema.parse(args)]);
  }

  async runTerminal(args: readonly string[]): Promise<HcTerminal> {
    const launched = terminalSchema.parse(await this.readJson(["run", "--json", ...argsSchema.parse(args)]));
    if (launched.labels === undefined || launched.created_ms === undefined) {
      return await this.get(launched.address);
    }
    return launched;
  }

  async coreSession(): Promise<HcCoreSession> {
    const { core, pid, core_session_id } = coreSchema.parse(await this.readJson(["server", "status", "--json"]));
    return { hostId: core.id, coreSessionId: core_session_id ?? String(pid) };
  }

  exec(args: readonly string[]): Promise<HcResult> {
    return this.runner(this.binary, ["exec", ...argsSchema.parse(args)]);
  }

  send(terminal: string, message: string, when?: "idle" | "working"): Promise<HcResult> {
    return this.runner(this.binary, ["send", ...(when ? ["--if", z.enum(["idle", "working"]).parse(when)] : []),
      "--", terminalName.parse(terminal), ...argsSchema.parse([message])]);
  }

  kill(terminal: string): Promise<HcResult> {
    return this.runner(this.binary, ["kill", "--", terminalName.parse(terminal)]);
  }

  rm(terminal: string): Promise<HcResult> {
    return this.runner(this.binary, ["rm", "--", terminalName.parse(terminal)]);
  }

  label(terminal: string, labels: readonly string[]): Promise<HcResult> {
    const pairs = z.array(z.string().regex(/^[A-Za-z0-9_.-]+=[^\x00]*$/u)).nonempty().parse(labels);
    return this.runner(this.binary, ["label", "--", terminalName.parse(terminal), ...pairs]);
  }

  private async readJson(args: readonly string[]): Promise<unknown> {
    const result = await this.runner(this.binary, args);
    if (result.exitCode !== 0) throw new HcCommandError(args[0] ?? "command", result);
    return JSON.parse(result.stdout);
  }
}
