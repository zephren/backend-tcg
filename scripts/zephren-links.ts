import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCOPE = "@zephren/";
const ROOT_DIR = path.resolve(import.meta.dir, "..");
const SCOPE_NODE_MODULES_DIR = path.join(ROOT_DIR, "node_modules", "@zephren");
const LOCAL_PACKAGES_DIR = path.join(os.homedir(), "code", "packages");

type Mode = "link" | "unlink" | "status";

/**
 * Reads root package.json and returns the unscoped names of all @zephren/* dependencies.
 */
function getZephrenPackageNames(): string[] {
  const pkgJsonPath = path.join(ROOT_DIR, "package.json");
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

  const allDeps = {
    ...pkgJson.dependencies,
    ...pkgJson.devDependencies,
  };

  return Object.keys(allDeps)
    .filter((name) => name.startsWith(SCOPE))
    .map((name) => name.slice(SCOPE.length))
    .sort();
}

/**
 * Returns lstat info for a path without throwing if the path does not exist.
 */
function safeLstat(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Replaces installed @zephren/* packages in node_modules with symlinks to ~/code/packages/<name>.
 */
function linkPackages(names: string[]): void {
  fs.mkdirSync(SCOPE_NODE_MODULES_DIR, { recursive: true });

  for (const name of names) {
    const localPath = path.join(LOCAL_PACKAGES_DIR, name);
    const targetPath = path.join(SCOPE_NODE_MODULES_DIR, name);

    if (!fs.existsSync(localPath)) {
      console.warn(`[skip] @zephren/${name}: local directory not found at ${localPath}`);
      continue;
    }

    // Use a relative symlink target (e.g. ../../../packages/<name>) to match existing repo convention
    const relativeTarget = path.relative(SCOPE_NODE_MODULES_DIR, localPath);
    const existing = safeLstat(targetPath);

    if (existing?.isSymbolicLink()) {
      const currentResolved = path.resolve(SCOPE_NODE_MODULES_DIR, fs.readlinkSync(targetPath));
      if (currentResolved === path.resolve(localPath)) {
        console.log(`[ok]   @zephren/${name}: already linked -> ${relativeTarget}`);
        continue;
      }
    }

    if (existing) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }

    fs.symlinkSync(relativeTarget, targetPath, "dir");
    console.log(`[link] @zephren/${name} -> ${relativeTarget}`);
  }
}

/**
 * Removes @zephren/* symlinks and runs `bun install` to restore registry-installed versions.
 */
function unlinkPackages(names: string[]): void {
  let removedCount = 0;

  for (const name of names) {
    const targetPath = path.join(SCOPE_NODE_MODULES_DIR, name);
    const existing = safeLstat(targetPath);

    if (!existing) {
      console.log(`[skip] @zephren/${name}: not present in node_modules`);
      continue;
    }

    if (!existing.isSymbolicLink()) {
      console.log(`[ok]   @zephren/${name}: already using registry install`);
      continue;
    }

    fs.unlinkSync(targetPath);
    removedCount += 1;
    console.log(`[unlink] @zephren/${name}`);
  }

  if (removedCount === 0) {
    console.log("No @zephren symlinks found; skipping bun install.");
    return;
  }

  // Reinstall so Bun restores the registry copies for the unlinked packages
  console.log("Running `bun install` to restore registry packages...");
  const result = Bun.spawnSync(["bun", "install"], {
    cwd: ROOT_DIR,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  if (result.exitCode !== 0) {
    process.exit(result.exitCode ?? 1);
  }
}

/**
 * Prints whether each @zephren/* package is symlinked, registry-installed, or missing.
 */
function printStatus(names: string[]): void {
  for (const name of names) {
    const targetPath = path.join(SCOPE_NODE_MODULES_DIR, name);
    const existing = safeLstat(targetPath);

    if (!existing) {
      console.log(`@zephren/${name}: missing`);
    } else if (existing.isSymbolicLink()) {
      console.log(`@zephren/${name}: linked -> ${fs.readlinkSync(targetPath)}`);
    } else {
      console.log(`@zephren/${name}: registry`);
    }
  }
}

function main(): void {
  const [rawMode, ...filterArgs] = process.argv.slice(2);
  const mode = rawMode as Mode | undefined;

  if (mode !== "link" && mode !== "unlink" && mode !== "status") {
    console.error("Usage: bun run scripts/zephren-links.ts <link|unlink|status> [package...]");
    process.exit(1);
  }

  const allNames = getZephrenPackageNames();
  const targetNames =
    filterArgs.length > 0
      ? filterArgs.map((arg) => (arg.startsWith(SCOPE) ? arg.slice(SCOPE.length) : arg))
      : allNames;

  // Validate explicitly requested package names against package.json
  const unknown = targetNames.filter((name) => !allNames.includes(name));
  if (unknown.length > 0) {
    console.error(`Unknown @zephren package(s) in package.json: ${unknown.join(", ")}`);
    console.error(`Available: ${allNames.join(", ")}`);
    process.exit(1);
  }

  if (mode === "link") {
    linkPackages(targetNames);
  } else if (mode === "unlink") {
    unlinkPackages(targetNames);
  } else {
    printStatus(targetNames);
  }
}

main();
