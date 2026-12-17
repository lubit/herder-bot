import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { ensurePrivateDirectory } from "../core/config.ts";

export interface DaemonLock {
  readonly path: string;
  readonly guardFd: number;
  release(): void;
}

type FlockLibrary = {
  readonly symbols: { flock(fd: number, operation: number): number };
  close(): void;
};

class LockBusyError extends Error {}

function isAlreadyRunning(path: string): LockBusyError {
  const owner = path.endsWith("/botd.lock") ? "Daemon is already running" : "Memory Git repository is locked";
  return new LockBusyError(owner + " (lock: " + path + ")");
}

function lockDirectory(fd: number, path: string): void {
  // flock on the stable directory serializes stale-file cleanup and replacement across processes.
  const { dlopen } = createRequire(import.meta.url)("bun:ffi") as {
    dlopen(path: string, symbols: object): FlockLibrary;
  };
  const library = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: ["int", "int"], returns: "int" },
  });
  const LOCK_EX = 2;
  const LOCK_NB = 4;
  try {
    if (library.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) throw isAlreadyRunning(path);
  } finally {
    library.close();
  }
}

function matchesFile(path: string, owner: BigIntStats): boolean {
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return current?.dev === owner.dev && current.ino === owner.ino;
}

function removeOwnedFile(path: string, owner: BigIntStats): void {
  if (matchesFile(path, owner)) unlinkSync(path);
}

function isLivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function clearStaleLock(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size > 64n || !matchesFile(path, info)) {
      throw new Error("Invalid lock file: " + path);
    }
    const record = readFileSync(fd, "utf8").trim();
    const pid = Number(record);
    if (record && (!/^[1-9][0-9]*$/u.test(record) || pid > 2_147_483_647)) {
      throw new Error("Invalid lock PID: " + path);
    }
    if (record && isLivePid(pid)) throw isAlreadyRunning(path);
    // An empty file can remain after a crash between O_EXCL and the PID write.
    removeOwnedFile(path, info);
  } finally {
    closeSync(fd);
  }
}

function openLock(path: string): number {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  try {
    return openSync(path, flags, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    clearStaleLock(path);
    return openSync(path, flags, 0o600);
  }
}

function acquirePidLockOnce(directory: string, path: string): DaemonLock {
  const guard = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let fd: number | undefined;
  let owner: BigIntStats | undefined;
  try {
    lockDirectory(guard, path);
    fd = openLock(path);
    owner = fstatSync(fd, { bigint: true });
    writeFileSync(fd, String(process.pid) + "\n");
  } catch (error) {
    try {
      if (owner) removeOwnedFile(path, owner);
    } finally {
      try { if (fd !== undefined) closeSync(fd); } finally { closeSync(guard); }
    }
    throw error;
  }

  let released = false;
  return Object.freeze({
    path, guardFd: guard,
    release() {
      if (released) return;
      released = true;
      try { removeOwnedFile(path, owner); }
      finally {
        try { closeSync(fd); } finally { closeSync(guard); }
      }
    },
  });
}

export function acquirePidLock(directory: string, name: "botd.lock" | ".memory-git.lock", waitMs = 0): DaemonLock {
  const path = join(directory, name);
  const deadline = performance.now() + waitMs;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { return acquirePidLockOnce(directory, path); } catch (error) {
      if (!(error instanceof LockBusyError) || performance.now() >= deadline) throw error;
      Atomics.wait(wait, 0, 0, Math.min(25, deadline - performance.now()));
    }
  }
}

export function acquireDaemonLock(stateDir: string): DaemonLock {
  const directory = resolve(stateDir);
  ensurePrivateDirectory(directory);
  return acquirePidLock(directory, "botd.lock");
}
