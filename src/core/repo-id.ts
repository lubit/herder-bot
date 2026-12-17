import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function git(path: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", ["--no-optional-locks", "-C", path, ...args], {
      encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "ignore"], timeout: 2500,
    }).trim() || undefined;
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (status === 1 || status === 128) return undefined;
    throw error;
  }
}

function normalizeRemote(remote: string, root: string): string {
  const path = (value: string) => value.replace(/^\/+|\/+$/gu, "").replace(/\.git$/iu, "");
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(remote)) {
    const url = new URL(remote);
    if (url.protocol === "file:") return "local:" + path(resolve(decodeURIComponent(url.pathname)));
    const port = url.protocol === "ssh:" && url.port === "22" ? "" : url.port;
    return url.hostname.toLowerCase() + (port ? ":" + port : "") + "/" + path(url.pathname);
  }
  const scp = /^(?:[^@/:]+@)?(\[[^\]]+\]|[^/:]+):(.+)$/u.exec(remote);
  if (scp) return scp[1]!.toLowerCase() + "/" + path(scp[2]!);
  return "local:" + path(resolve(root, remote));
}

export function canonicalRepoId(repoPath: string): string {
  if (!repoPath.trim() || repoPath.includes("\0")) throw new Error("Invalid repository path");
  const directory = realpathSync(repoPath);
  if (!statSync(directory).isDirectory()) throw new Error("Repository path must be a directory");
  const root = git(directory, ["rev-parse", "--show-toplevel"]) ?? directory;
  const remoteName = git(root, ["remote"])?.split("\n").sort()[0];
  const remote = git(root, ["config", "--get", "remote.origin.url"])
    ?? (remoteName ? git(root, ["config", "--get", "remote." + remoteName + ".url"]) : undefined);
  return createHash("sha256").update(remote ? "remote:" + normalizeRemote(remote, root) : "path:" + realpathSync(root))
    .digest("hex").slice(0, 16);
}

export function tryCanonicalRepoId(path: string): string | undefined {
  try { return canonicalRepoId(path); } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

export function repositorySlug(path: string): string {
  return basename(resolve(path)).normalize("NFKC").replace(/[^\p{L}\p{N}_.-]+/gu, "-").replace(/^[.]+/u, "").slice(0, 128);
}

export interface RepositoryDirectory {
  readonly repoId: string;
  readonly path: string;
  readonly slug: string;
}

export class RepositoryScope {
  readonly ids: ReadonlySet<string> | undefined;
  private readonly repositories: readonly RepositoryDirectory[];

  constructor(allowedPaths?: readonly string[], knownPaths: readonly { readonly path: string; readonly slug?: string }[] = []) {
    const load = (path: string, slug = repositorySlug(path)): RepositoryDirectory[] => {
      const repoId = tryCanonicalRepoId(path);
      return repoId ? [{ repoId, path, slug }] : [];
    };
    const allowed = allowedPaths?.flatMap((path) => load(path));
    this.ids = allowed && new Set(allowed.map(({ repoId }) => repoId));
    this.repositories = [...allowed ?? [], ...knownPaths.flatMap(({ path, slug }) => load(path, slug))];
  }

  resolve(hint: string | undefined | null): string | undefined {
    if (!hint) return undefined;
    if (isAbsolute(hint)) {
      if (!statSync(hint, { throwIfNoEntry: false })?.isDirectory()) return undefined;
      const candidate = tryCanonicalRepoId(hint);
      return candidate && this.permits(candidate) ? candidate : undefined;
    }
    if (/^[a-f0-9]{16}$/u.test(hint)) return this.permits(hint) ? hint : undefined;
    const matches = [...new Set(this.repositories.filter(({ slug, repoId }) => slug === hint && this.permits(repoId)).map(({ repoId }) => repoId))];
    return matches.length === 1 ? matches[0] : undefined;
  }

  permits(id: string): boolean { return this.ids?.has(id) ?? true; }
  directories(): ReadonlyMap<string, string> {
    return new Map(this.repositories.filter(({ repoId }) => this.permits(repoId)).map(({ repoId, path }) => [repoId, path]));
  }
}
