import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readlink, rm, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import type { SkillsRegistry } from "./model.ts";
import { assertSkillDirectory, resolveSkillSource } from "./registry.ts";
import { assertSafeSegment, atomicWriteFile, childPath, isInside } from "./safety.ts";

const execGit = promisify(execFile);

export type ProjectTargetId = "agents" | "claude";

const PROJECT_TARGET_DIRS: Record<ProjectTargetId, string> = {
  agents: path.join(".agents", "skills"),
  claude: path.join(".claude", "skills"),
};

const EXCLUDE_START = "# >>> skillmanager project mounts >>>";
const EXCLUDE_END = "# <<< skillmanager project mounts <<<";

export interface ProjectManagedLink {
  target: ProjectTargetId;
  skill: string;
  linkPath: string;
  targetPath: string;
}

export interface ProjectMountState {
  version: 1;
  library: string;
  targets: ProjectTargetId[];
  skills: string[];
  links: ProjectManagedLink[];
}

export interface ProjectPlanAction {
  action: "create" | "keep" | "retarget" | "remove" | "conflict";
  target: ProjectTargetId;
  skill: string;
  linkPath: string;
  targetPath: string;
  previousTargetPath?: string;
  reason?: string;
}

export interface ProjectPlan {
  projectDir: string;
  library: string;
  targets: ProjectTargetId[];
  skills: string[];
  actions: ProjectPlanAction[];
  excludeUpdated?: boolean;
}

export function parseProjectTargets(raw?: string): ProjectTargetId[] {
  if (!raw || raw === "agents") return ["agents"];
  if (raw === "all") return ["agents", "claude"];
  const parts = [...new Set(raw.split(",").map((item) => item.trim()).filter(Boolean))];
  if (!parts.length) return ["agents"];
  const result: ProjectTargetId[] = [];
  for (const part of parts) {
    if (part !== "agents" && part !== "claude") {
      throw new Error(`不支持的项目挂载目标：${part}（可选：agents、claude、all）`);
    }
    result.push(part);
  }
  return result;
}

export function expandSkillSelectors(registry: SkillsRegistry, selectors: string[]): string[] {
  const resolved: string[] = [];
  for (const raw of selectors) {
    const token = raw.trim();
    if (!token) continue;
    if (token.startsWith("@")) {
      const groupName = token.slice(1);
      assertSafeSegment(groupName, "group");
      const group = registry.group?.[groupName];
      if (!group) throw new Error(`未定义 Skill 分组：@${groupName}`);
      for (const skillName of group.skills) {
        if (!registry.skill[skillName]) {
          throw new Error(`分组 @${groupName} 引用了未登记的 Skill：${skillName}`);
        }
        resolved.push(skillName);
      }
    } else {
      assertSafeSegment(token, "Skill");
      if (!registry.skill[token]) throw new Error(`未登记 Skill：${token}`);
      resolved.push(token);
    }
  }
  return [...new Set(resolved)];
}

function projectStatePath(projectDir: string): string {
  return path.join(projectDir, ".skillmanager", "project.json");
}

export async function readProjectMountState(projectDir: string, library: string): Promise<ProjectMountState> {
  const filePath = projectStatePath(projectDir);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as ProjectMountState;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.links) || !Array.isArray(parsed.skills)) {
      throw new Error(`项目挂载状态格式无效：${filePath}`);
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, library: path.resolve(library), targets: ["agents"], skills: [], links: [] };
    }
    throw error;
  }
}

async function withExcludeLock<T>(excludePath: string, update: () => Promise<T>): Promise<T> {
  const lockPath = `${excludePath}.skillmanager.lock`;
  for (let attempt = 0; ; attempt += 1) {
    const lock = await open(lockPath, "wx").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") {
        if (attempt < 49) return undefined;
        throw new Error(`Git 忽略规则正在被另一个 SkillManager 进程更新：${lockPath}`, { cause: error });
      }
      throw error;
    });
    if (!lock) {
      await delay(40);
      continue;
    }
    try {
      return await update();
    } finally {
      try {
        await lock.close();
      } finally {
        await unlink(lockPath);
      }
    }
  }
}

async function updateGitExclude(projectDir: string, links: ProjectManagedLink[]): Promise<boolean> {
  const dotGit = await lstat(path.join(projectDir, ".git")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!dotGit) return false;

  const { stdout } = await execGit(
    "git", ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir", "--git-path", "info/exclude"],
    { cwd: projectDir },
  );
  const [gitDir, commonDir, excludePath] = stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  if (!gitDir || !commonDir || !excludePath) throw new Error("无法定位 Git 忽略规则文件");

  // Git reads a shared exclude file; give each linked worktree its own block in it.
  // Keep the original marker for the main checkout so existing installs update in place.
  const owner = path.relative(commonDir, gitDir);
  const suffix = owner ? " " + createHash("sha256").update(owner).digest("hex") : "";
  const start = EXCLUDE_START.replace(/ >>>$/, suffix + " >>>");
  const end = EXCLUDE_END.replace(/ <<<$/, suffix + " <<<");
  const blockRegex = new RegExp("^" + start + "\r?\n[\\s\\S]*?^" + end + "\r?(?:\n|$)", "m");

  await mkdir(path.dirname(excludePath), { recursive: true });
  return withExcludeLock(excludePath, async () => {
    const existing = await readFile(excludePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const newline = existing.includes("\r\n") ? "\r\n" : "\n";
    const relEntries = [
      ".skillmanager/project.json",
      ...links.map((link) => path.relative(projectDir, link.linkPath).split(path.sep).join("/")),
    ].sort();
    const block = links.length ? [start, ...new Set(relEntries), end, ""].join(newline) : "";
    const next = blockRegex.test(existing)
      ? existing.replace(blockRegex, () => block)
      : block ? existing + (existing && !existing.endsWith("\n") ? newline : "") + block : existing;
    if (next === existing) return false;
    await atomicWriteFile(excludePath, next);
    return true;
  });
}

async function currentLinkTarget(linkPath: string): Promise<string | undefined> {
  const stat = await lstat(linkPath).catch(() => undefined);
  return stat?.isSymbolicLink()
    ? path.resolve(path.dirname(linkPath), await readlink(linkPath))
    : undefined;
}

export async function buildProjectPlan(
  projectDir: string,
  library: string,
  registry: SkillsRegistry,
  desiredSkills: string[],
  desiredTargets: ProjectTargetId[],
): Promise<ProjectPlan> {
  const resolvedProject = path.resolve(projectDir);
  const resolvedLibrary = path.resolve(library);
  const state = await readProjectMountState(resolvedProject, resolvedLibrary);
  const actions: ProjectPlanAction[] = [];
  const desiredKeys = new Set<string>();

  for (const target of desiredTargets) {
    const targetRoot = path.join(resolvedProject, PROJECT_TARGET_DIRS[target]);
    for (const skillName of desiredSkills) {
      if (!registry.skill[skillName]) {
        throw new Error(`未登记 Skill：${skillName}`);
      }
      const targetPath = resolveSkillSource(resolvedLibrary, registry, skillName);
      await assertSkillDirectory(skillName, targetPath, resolvedLibrary);
      const linkPath = childPath(targetRoot, skillName, "项目 Skill 入口");
      desiredKeys.add(`${target}/${skillName}`);
      const managed = state.links.find((item) => item.target === target && item.skill === skillName);
      const stat = await lstat(linkPath).catch(() => undefined);

      if (!stat) {
        actions.push({ action: "create", target, skill: skillName, linkPath, targetPath });
      } else if (!stat.isSymbolicLink()) {
        actions.push({
          action: "conflict",
          target,
          skill: skillName,
          linkPath,
          targetPath,
          reason: "项目目录中已存在真实文件或原生 Skill 目录，拒绝覆盖",
        });
      } else {
        const actual = path.resolve(path.dirname(linkPath), await readlink(linkPath));
        if (actual === path.resolve(targetPath)) {
          actions.push({ action: "keep", target, skill: skillName, linkPath, targetPath });
        } else if (managed && actual === path.resolve(managed.targetPath) && isInside(resolvedLibrary, actual)) {
          actions.push({
            action: "retarget",
            target,
            skill: skillName,
            linkPath,
            targetPath,
            previousTargetPath: actual,
          });
        } else {
          actions.push({
            action: "conflict",
            target,
            skill: skillName,
            linkPath,
            targetPath,
            reason: `项目中已存在指向其他路径的软链接：${actual}`,
          });
        }
      }
    }
  }

  for (const managed of state.links) {
    if (desiredKeys.has(`${managed.target}/${managed.skill}`)) continue;
    const stat = await lstat(managed.linkPath).catch(() => undefined);
    if (!stat) continue;
    if (!stat.isSymbolicLink()) {
      actions.push({
        action: "conflict",
        target: managed.target,
        skill: managed.skill,
        linkPath: managed.linkPath,
        targetPath: managed.targetPath,
        reason: "受管项目入口已被替换为真实文件，拒绝删除",
      });
      continue;
    }
    const actual = path.resolve(path.dirname(managed.linkPath), await readlink(managed.linkPath));
    if (actual !== path.resolve(managed.targetPath) || !isInside(resolvedLibrary, actual)) {
      actions.push({
        action: "conflict",
        target: managed.target,
        skill: managed.skill,
        linkPath: managed.linkPath,
        targetPath: managed.targetPath,
        reason: `受管项目入口已被改向，拒绝删除：${actual}`,
      });
      continue;
    }
    actions.push({
      action: "remove",
      target: managed.target,
      skill: managed.skill,
      linkPath: managed.linkPath,
      targetPath: managed.targetPath,
    });
  }

  return {
    projectDir: resolvedProject,
    library: resolvedLibrary,
    targets: desiredTargets,
    skills: desiredSkills,
    actions,
  };
}

export async function applyProjectPlan(
  plan: ProjectPlan,
  options: { exclude?: boolean } = {},
): Promise<{ applied: number; conflicts: number; excludeUpdated: boolean }> {
  const conflicts = plan.actions.filter((item) => item.action === "conflict");
  if (conflicts.length) {
    return { applied: 0, conflicts: conflicts.length, excludeUpdated: false };
  }

  let applied = 0;
  for (const action of plan.actions) {
    if (action.action === "create") {
      await mkdir(path.dirname(action.linkPath), { recursive: true });
      await symlink(action.targetPath, action.linkPath, "dir");
      applied += 1;
    } else if (action.action === "retarget") {
      await unlink(action.linkPath);
      await symlink(action.targetPath, action.linkPath, "dir");
      applied += 1;
    } else if (action.action === "remove") {
      await unlink(action.linkPath);
      applied += 1;
    }
  }

  const activeLinks: ProjectManagedLink[] = plan.actions
    .filter((item) => item.action === "create" || item.action === "keep" || item.action === "retarget")
    .map((item) => ({
      target: item.target,
      skill: item.skill,
      linkPath: item.linkPath,
      targetPath: item.targetPath,
    }));

  const statePath = projectStatePath(plan.projectDir);
  if (activeLinks.length) {
    await mkdir(path.dirname(statePath), { recursive: true });
    const nextState: ProjectMountState = {
      version: 1,
      library: plan.library,
      targets: plan.targets,
      skills: plan.skills,
      links: activeLinks,
    };
    await atomicWriteFile(statePath, `${JSON.stringify(nextState, null, 2)}\n`);
  } else {
    await rm(statePath, { force: true });
  }

  const excludeUpdated = options.exclude !== false
    ? await updateGitExclude(plan.projectDir, activeLinks)
    : false;

  return { applied, conflicts: 0, excludeUpdated };
}

export async function listProjectMounts(
  projectDir: string,
  library: string,
  registry: SkillsRegistry,
): Promise<{
  projectDir: string;
  library: string;
  targets: ProjectTargetId[];
  skills: string[];
  links: Array<ProjectManagedLink & { status: "ok" | "missing" | "drifted" | "broken" }>;
  availableGroups: Record<string, { skills: string[]; description?: string }>;
}> {
  const resolvedProject = path.resolve(projectDir);
  const state = await readProjectMountState(resolvedProject, library);
  const links = [];
  for (const link of state.links) {
    const actual = await currentLinkTarget(link.linkPath);
    let status: "ok" | "missing" | "drifted" | "broken" = "ok";
    if (!actual) {
      status = "missing";
    } else if (actual !== path.resolve(link.targetPath)) {
      status = "drifted";
    } else {
      const targetExists = await lstat(path.join(actual, "SKILL.md")).then((s) => s.isFile()).catch(() => false);
      if (!targetExists) status = "broken";
    }
    links.push({ ...link, status });
  }
  return {
    projectDir: resolvedProject,
    library: path.resolve(library),
    targets: state.targets,
    skills: state.skills,
    links,
    availableGroups: registry.group ?? {},
  };
}
