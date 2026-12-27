import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ClaudeCodeProfileError,
  requirePrivateProfileDirectories,
} from "./claude-code-profile.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Claude Code private profile directories", () => {
  test("accepts a canonical 0700 layout owned by the effective uid", async () => {
    const layout = await privateLayout();
    expect(() => requirePrivateProfileDirectories(layout)).not.toThrow();
  });

  test.each([
    ["world-readable profile root", "profile_root", async (layout: Layout) => {
      await chmod(layout.profile_root, 0o755);
    }],
    ["group-writable config dir", "config_dir", async (layout: Layout) => {
      await chmod(layout.config_dir, 0o770);
    }],
    ["setgid config dir", "config_dir", async (layout: Layout) => {
      // Pinned Bun 1.3.14's chmod compatibility layer drops S_ISGID on Darwin;
      // use platform chmod so this test actually establishes the unsafe mode.
      execFileSync("/bin/chmod", ["02700", layout.config_dir]);
      expect(lstatSync(layout.config_dir).mode & 0o7777).toBe(0o2700);
    }],
    ["world-writable temporary dir", "temporary_dir", async (layout: Layout) => {
      await chmod(layout.temporary_dir, 0o777);
    }],
    ["symlinked config dir", "config_dir", async (layout: Layout) => {
      await rm(layout.config_dir, { recursive: true });
      await mkdir(join(layout.profile_root, "real"), { mode: 0o700 });
      await symlink(join(layout.profile_root, "real"), layout.config_dir);
    }],
    ["missing temporary dir", "temporary_dir", async (layout: Layout) => {
      await rm(layout.temporary_dir, { recursive: true });
    }],
    ["regular file as config dir", "config_dir", async (layout: Layout) => {
      await rm(layout.config_dir, { recursive: true });
      await writeFile(layout.config_dir, "", { mode: 0o700 });
    }],
  ])("fails closed on %s naming the role only", async (_name, roleRef, mutate) => {
    const layout = await privateLayout();
    await mutate(layout);
    let error: unknown;
    try {
      requirePrivateProfileDirectories(layout);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ClaudeCodeProfileError);
    expect(error).toMatchObject({ code: "HARNESS_PROFILE_UNSAFE", roleRef });
    expect((error as Error).message).not.toContain(layout.profile_root);
  });

  test("rejects relative, non-canonical, and root paths", async () => {
    const layout = await privateLayout();
    const roleOf = (directories: Layout) => {
      try {
        requirePrivateProfileDirectories(directories);
      } catch (error) {
        return (error as ClaudeCodeProfileError).roleRef;
      }
      return undefined;
    };
    expect(roleOf({ ...layout, profile_root: "relative" })).toBe("profile_root");
    expect(roleOf({ ...layout, temporary_dir: `${layout.temporary_dir}/.` })).toBe("temporary_dir");
    expect(roleOf({ ...layout, config_dir: "/" })).toBe("config_dir");
  });
});

type Layout = Record<"profile_root" | "config_dir" | "temporary_dir", string>;

async function privateLayout(): Promise<Layout> {
  // `/tmp` is root-owned on macOS; chmod 02700 there is stripped back to 0700
  // for users who are not members of its owning group. Keep this fixture under
  // the user-owned checkout so the setgid mutation below is observable.
  const root = await realpath(await mkdtemp(join(process.cwd(), ".spaces-claude-code-profile.")));
  roots.push(root);
  const profile_root = join(root, "profile");
  await mkdir(profile_root, { mode: 0o700 });
  await mkdir(join(profile_root, ".claude"), { mode: 0o700 });
  await mkdir(join(profile_root, "tmp"), { mode: 0o700 });
  return {
    profile_root,
    config_dir: join(profile_root, ".claude"),
    temporary_dir: join(profile_root, "tmp"),
  };
}
