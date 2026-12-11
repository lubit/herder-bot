#!/usr/bin/env -S bun --config=/dev/null --no-env-file
import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

const pathArg = z.string().max(4096).regex(/^[^\x00-\x1f\x7f]+$/u).refine(isAbsolute, "Expected an absolute path");
const launchSchema = z.object({ worktree: pathArg, attemptDir: pathArg, gitDir: pathArg.optional(),
  argv: z.array(z.string().regex(/^[^\x00]*$/u)).readonly().refine((args) => Boolean(args[0] && !args[0].startsWith("-"))) });

function ownedDirectory(path: string, privateMode = false): string {
  const info = lstatSync(path);
  if (!info.isDirectory() || (privateMode && ((info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.()))) {
    throw new Error("Expected an owned private attempt directory or a real worktree directory");
  }
  return pathArg.parse(realpathSync(path));
}

function contains(parent: string, path: string): boolean {
  const suffix = relative(parent, path);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

function aliases(path: string): readonly string[] {
  const absolute = resolve(pathArg.parse(path));
  try { return [absolute, realpathSync(absolute)]; } catch { return [absolute]; }
}

const runtimeRoot = resolve(import.meta.dir, "..");
const inherited = /^(?:TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|COLORTERM|LANG|LC_[A-Z_]+|TZ|NO_COLOR|CLICOLOR)$/u;

function childEnvironment(env: NodeJS.ProcessEnv, cwd: string, attemptDir: string): NodeJS.ProcessEnv {
  const path = (env.PATH ?? "").split(delimiter).filter((part) => pathArg.safeParse(part).success);
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key, value]) => inherited.test(key) && value !== undefined)),
    PATH: [...new Set([...path, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(delimiter),
    HOME: attemptDir, TMPDIR: attemptDir, PWD: cwd, GIT_OPTIONAL_LOCKS: "0",
    CLAUDE_CODE_SILENT_TURN_REMINDER: "0", HC_BOT_ATTEMPT_DIR: attemptDir,
  };
}

const subpath = (path: string) => '(subpath ' + JSON.stringify(pathArg.parse(path)) + ')';
const literal = (path: string) => '(literal ' + JSON.stringify(pathArg.parse(path)) + ')';

function seatbeltProfile(worktree: string, attemptDir: string, gitDir: string | undefined, env: NodeJS.ProcessEnv): string {
  const homes = [...new Set([userInfo().homedir, env.HOME]
    .filter((dir): dir is string => pathArg.safeParse(dir).success).flatMap(aliases))];
  const homeRoots = homes.filter((home) => home !== "/").map((home) => dirname(home) === "/" ? home : dirname(home));
  const readRoots = [...new Set(["/Users", "/Volumes", "/private/tmp", "/private/var/folders", ...homeRoots]
    .flatMap(aliases))].map(subpath).join(" ");
  const privatePaths = homes.flatMap((home) => [".ssh", ".aws", ".gnupg", "Library/Keychains", ".local/state/herdr-core"]
    .flatMap((dir) => aliases(join(home, dir))));
  const hostSockets = [env.HC_SOCKET, env.HC_TERMINAL_SOCKET].filter((path): path is string => Boolean(path?.startsWith("/")))
    .flatMap(aliases);
  const programs = ["bin", "src", "node_modules"].map((dir) => join(runtimeRoot, dir));
  const devices = [literal("/dev/null"), literal("/dev/zero"), literal("/dev/random"), literal("/dev/urandom"),
    literal("/dev/tty"), '(regex #"^/dev/ttys[0-9]+$")'];
  const readable = [...new Set([...programs, worktree, attemptDir, dirname(process.execPath), ...(gitDir ? [gitDir] : [])]
    .flatMap(aliases))];
  const programFiles = [...new Set(["package.json", "tsconfig.json"].flatMap((file) => aliases(join(runtimeRoot, file))))];
  return [
    "(version 1)",
    "(allow default)",
    // dyld and /bin/sh need system paths that vary with the macOS boot volume.
    "(deny file-read-data " + readRoots + ")",
    "(allow file-read-metadata " + readRoots + ")",
    // Seatbelt gives explicit file-read-data rules precedence over file-read*.
    "(allow file-read* file-read-data " + [
      ...readable.map(subpath), ...programFiles.map(literal), ...new Set(aliases(process.execPath).map(literal)),
    ].join(" ") + ")",
    "(deny file-write*)",
    "(allow file-write* " + [subpath(worktree), subpath(attemptDir), literal("/dev/null"), literal("/dev/tty"), devices.at(-1)].join(" ") + ")",
    "(deny file-read* file-read-data " + [...new Set([...privatePaths, "/Library/Keychains"])].map(subpath).join(" ") + ")",
    "(deny file-read* file-read-data (require-all " + subpath(dirname(attemptDir)) + " (require-not " + subpath(attemptDir) + ")))",
    ...(hostSockets.length ? ["(deny file-read* file-read-data " + [...new Set(hostSockets)].map(literal).join(" ") + ")"] : []),
    "(deny network* (remote unix-socket))",
    "(deny network* (local unix-socket))",
    '(deny network-outbound (remote ip "localhost:*"))',
    '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.SecurityServer") (global-name "com.apple.secd"))',
    "(deny process-info* (require-not (require-any (target self) (target children))))",
    "(deny signal (require-not (require-any (target self) (target children))))",
  ].join("\n");
}

export function planWorkerLaunch(input: z.input<typeof launchSchema>, env: NodeJS.ProcessEnv = process.env) {
  const args = launchSchema.parse(input);
  const worktree = ownedDirectory(args.worktree);
  const attemptDir = ownedDirectory(args.attemptDir, true);
  if (contains(worktree, attemptDir) || contains(dirname(attemptDir), worktree)) {
    throw new Error("The worktree and attempt areas overlap");
  }
  const gitDir = args.gitDir === undefined ? undefined : ownedDirectory(args.gitDir);
  return {
    command: "/usr/bin/sandbox-exec", args: ["-p", seatbeltProfile(worktree, attemptDir, gitDir, env), ...args.argv],
    cwd: worktree, env: childEnvironment(env, worktree, attemptDir),
  } as const;
}

export function runWorkerWrapper(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [worktreeFlag, worktree, attemptFlag, attemptDir, ...rest] = argv;
  const [gitDir, command] = rest[0] === "--git-dir" ? [rest[1], rest.slice(2)] : [undefined, rest];
  if (worktreeFlag !== "--worktree" || attemptFlag !== "--attempt-dir" || !worktree || !attemptDir || command[0] !== "--" || !command[1]) {
    throw new Error("Usage: hc-bot-wrap --worktree <path> --attempt-dir <path> [--git-dir <path>] -- <program> [args...]");
  }
  if (process.platform !== "darwin") throw new Error("The worker sandbox requires macOS Seatbelt");
  const launch = planWorkerLaunch({ worktree, attemptDir, gitDir, argv: command.slice(1) }, env);
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (status) => resolve(status ?? 1));
  });
}

if ((import.meta as ImportMeta & { readonly main?: boolean }).main) {
  try {
    process.exitCode = await runWorkerWrapper(process.argv.slice(2));
  } catch (error) {
    process.stderr.write("hc-bot-wrap: " + (error instanceof Error ? error.message : "launch failed") + "\n");
    process.exitCode = 1;
  }
}
