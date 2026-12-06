---
name: skillmanager
description: Manage Agent Skills from a dedicated SkillLibrary (`~/MySkills`) across global allowlists, skill groups, and on-demand project mounts. Use when the user asks which Agent or project should receive a Skill, wants to attach/detach library Skills to the current project, organize groups, or inspect/sync/audit Skills. Never modify project-native or Plugin/System-owned Skills.
---

# SkillManager

Use the `skillmgr` CLI as the only mutation interface. Never create ad-hoc links with `ln -s`, and never treat an Agent's own Skill directory as the source library.

## Scope

- Managed originals live under the configured SkillLibrary, normally `~/MySkills`.
- Agent global Skill directories are distribution targets for core cross-workspace Skills only.
- Project mounts attach selected library Skills or `@groups` into a project's `.agents/skills/` (and optionally `.claude/skills/`), hidden locally via `.git/info/exclude` without touching `.gitignore`.
- Project-native Skills remain owned by their projects and are never overwritten.
- Plugin, System, bundled, and Runtime Skills are read-only inventory. Explain their owner instead of copying or linking them.

## Workflow

1. For discovery or diagnosis, run the relevant read-only command: `skillmgr list`, `group list`, `project list`, `inventory`, `explain`, `agent detect`, `plan`, `audit`, `doctor`, `library status`, or `source list`.
2. For **global distribution**, update allowlists with `skillmgr target set`, `target all`, `target remove`, or `target clear` (to make a Skill project-only), then preview with `skillmgr plan` and apply with `skillmgr sync --apply`.
3. For **on-demand project mounting** (when the user asks to attach a Skill or `@group` to the current project):
   - Check available Skills and `@groups` via `skillmgr list` or `skillmgr group list`.
   - Preview with `skillmgr project attach <skill|@group>... [--target agents|claude|all]` and apply with `--apply`.
   - After attaching, if the user wants to use the Skill immediately in the current turn, read the newly linked `SKILL.md` directly so it takes effect without restarting the session.
   - Use `skillmgr project detach <skill|@group>... --apply` to cleanly unmount, or `skillmgr project sync --apply` to repair links.
4. For **floating/no-project workspaces** where the user explicitly asks to use a project-only library Skill once: locate its path via `skillmgr explain <skill>` and read its `SKILL.md` directly without creating symlinks.
5. Run `skillmgr plan` and inspect creates, removals, safe `retarget` actions, and conflicts before applying global distribution.
6. Run `skillmgr sync --apply` only when the requested target change is explicit and the plan contains no unexpected removal or conflict. A `retarget` is safe only when the current link still matches SkillManager's recorded target and that old target is inside the SkillLibrary.
7. For legacy cleanup, run `skillmgr migrate plan --output <file>`. Do not change `review` candidates until the user confirms the action: use `adopt` to move a personal original into MySkills, `relink` to replace a legacy entry with an existing same-name library Skill, `retire` only when the plan identifies a same-name Codex System/Plugin replacement, and `prune` only when the plan marks a symlink as broken. `adopt` and `relink` require an explicit Agent allowlist.
8. Use `skillmgr external trust <agent> <skill> --owner <owner>` only for a verified project-owned link whose original must stay with its project. Provider-installed `.agents` Skills and Aily Runtime Skills are detected automatically.
9. After applying and verifying a migration, keep its transaction ID until rollback is no longer needed, then run `skillmgr migrate finalize <transaction-id>` to revalidate the result and remove only that transaction's backup.

Use `--library <path>` when the library is not `~/MySkills`. Prefer JSON output when results need to be reasoned over or reported.

## Safety invariants

- A Skill without an Agent allowlist is not distributed.
- Never overwrite a real directory or an unmanaged link in an Agent target.
- Never retarget a link whose current target differs from managed state or whose old target is outside the SkillLibrary.
- Never mark an unknown link as external merely to silence a migration candidate; verify its owner, target, and `SKILL.md` first.
- Do not break a whole-directory alias automatically; report it through `doctor` or the migration plan.
- Do not manage a Skill whose owner is Plugin, System, bundled, or Runtime.
- Update third-party Git sources explicitly; do not silently advance their locked commit.
- If a Skill requires a host capability the target Agent lacks, preserve the conflict and explain it.
- Use `migrate rollback <transaction-id>` when a completed migration must be reverted.
