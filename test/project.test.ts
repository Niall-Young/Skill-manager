import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCli } from "../src/cli-app.ts";

async function invoke(argv: string[], cwd: string, home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    cwd,
    home,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

test("project attach, detach, groups, target clear, and .git/info/exclude isolation", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "skillmgr-project-"));
  const home = path.join(tempRoot, "home");
  const library = path.join(home, "MySkills");
  const project = path.join(tempRoot, "demo-app");

  try {
    await mkdir(path.join(home, ".codex", "skills"), { recursive: true });
    await mkdir(project, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: project, stdio: "ignore" });

    assert.equal((await invoke(["library", "init", library], tempRoot, home)).code, 0);
    assert.equal((await invoke(["agent", "approve", "codex"], tempRoot, home)).code, 0);

    for (const name of ["gsap-core", "gsap-react", "figma"]) {
      const dir = path.join(library, "owned", name);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: test ${name}\n---\n`, "utf8");
    }

    // Add gsap-core globally first, then clear global target to make it project-only
    assert.equal((await invoke(["skill", "add", "own", "gsap-core", "--agents", "codex"], tempRoot, home)).code, 0);
    assert.equal((await invoke(["sync", "--apply"], tempRoot, home)).code, 0);
    assert.ok((await lstat(path.join(home, ".codex", "skills", "gsap-core"))).isSymbolicLink());

    assert.equal((await invoke(["target", "clear", "gsap-core"], tempRoot, home)).code, 0);
    assert.equal((await invoke(["sync", "--apply"], tempRoot, home)).code, 0);
    await assert.rejects(() => lstat(path.join(home, ".codex", "skills", "gsap-core")));

    // Add project-only skills directly
    assert.equal((await invoke(["skill", "add", "own", "gsap-react", "--project-only"], tempRoot, home)).code, 0);
    assert.equal((await invoke(["skill", "add", "own", "figma", "--project-only"], tempRoot, home)).code, 0);

    // Define @gsap group
    assert.equal((await invoke(["group", "set", "gsap", "gsap-core,gsap-react", "--description", "GSAP bundle"], tempRoot, home)).code, 0);

    // Preview project attach (dry-run does not create symlinks)
    const preview = await invoke(["project", "attach", "@gsap", "figma", "--dir", project, "--target", "all"], tempRoot, home);
    assert.equal(preview.code, 0);
    const previewPlan = JSON.parse(preview.stdout);
    assert.equal(previewPlan.actions.length, 6);
    await assert.rejects(() => lstat(path.join(project, ".agents", "skills", "gsap-core")));

    // Apply project attach
    const applied = await invoke(["project", "attach", "@gsap", "figma", "--dir", project, "--target", "all", "--apply"], tempRoot, home);
    assert.equal(applied.code, 0);
    const appliedJson = JSON.parse(applied.stdout);
    assert.equal(appliedJson.summary.applied, 6);
    assert.equal(appliedJson.summary.excludeUpdated, true);

    const linkedTarget = await readlink(path.join(project, ".agents", "skills", "gsap-core"));
    assert.equal(linkedTarget, path.join(library, "owned", "gsap-core"));
    assert.ok((await lstat(path.join(project, ".claude", "skills", "figma"))).isSymbolicLink());

    // Git working tree should stay completely clean via .git/info/exclude
    const gitStatus = execFileSync("git", ["status", "--short"], { cwd: project, encoding: "utf8" }).trim();
    assert.equal(gitStatus, "");
    const excludeContent = await readFile(path.join(project, ".git", "info", "exclude"), "utf8");
    assert.match(excludeContent, /\.agents\/skills\/gsap-core/);
    assert.match(excludeContent, /\.skillmanager\/project\.json/);

    // List project mounts
    const listed = await invoke(["project", "list", "--dir", project], tempRoot, home);
    assert.equal(listed.code, 0);
    const listJson = JSON.parse(listed.stdout);
    assert.deepEqual(listJson.skills.sort(), ["figma", "gsap-core", "gsap-react"]);
    assert.ok(listJson.links.every((link: { status: string }) => link.status === "ok"));

    // Detach @gsap, leaving figma attached
    const detached = await invoke(["project", "detach", "@gsap", "--dir", project, "--apply"], tempRoot, home);
    assert.equal(detached.code, 0);
    await assert.rejects(() => lstat(path.join(project, ".agents", "skills", "gsap-core")));
    assert.ok((await lstat(path.join(project, ".agents", "skills", "figma"))).isSymbolicLink());

    // Detach figma, cleaning up state and exclude block
    const detachedAll = await invoke(["project", "detach", "figma", "--dir", project, "--apply"], tempRoot, home);
    assert.equal(detachedAll.code, 0);
    await assert.rejects(() => lstat(path.join(project, ".skillmanager", "project.json")));
    const excludeAfter = await readFile(path.join(project, ".git", "info", "exclude"), "utf8");
    assert.doesNotMatch(excludeAfter, /skillmanager project mounts/);

    // Protect project-native skill directory from overwrite
    const nativeDir = path.join(project, ".agents", "skills", "figma");
    await mkdir(nativeDir, { recursive: true });
    await writeFile(path.join(nativeDir, "SKILL.md"), "---\nname: figma\ndescription: native\n---\n", "utf8");
    const conflictRun = await invoke(["project", "attach", "figma", "--dir", project, "--target", "agents", "--apply"], tempRoot, home);
    assert.equal(conflictRun.code, 1);
    const conflictJson = JSON.parse(conflictRun.stdout);
    assert.equal(conflictJson.summary.conflicts, 1);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
