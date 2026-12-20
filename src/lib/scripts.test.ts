import { describe, expect, it } from "vitest";

interface FsModule {
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  mkdtempSync(prefix: string): string;
  readFileSync(path: string, encoding: "utf8"): string;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  writeFileSync(path: string, data: string): void;
}

interface OsModule {
  tmpdir(): string;
}

interface PathModule {
  dirname(path: string): string;
  join(...paths: string[]): string;
  resolve(...paths: string[]): string;
}

interface UrlModule {
  fileURLToPath(url: string): string;
  pathToFileURL(path: string): URL;
}

interface CheckDocsModule {
  parseBuiltinSkills(content: string): string[] | null;
  checkDocs(options?: { rootDir?: string }): { ok: boolean; errors: string[]; builtinSkills: string[] };
}

interface BumpVersionModule {
  bumpVersion(options: { rootDir?: string; version: string }): { version: string; touched: string[] };
}

const importNode = <T>(specifier: string): Promise<T> => import(/* @vite-ignore */ specifier) as Promise<T>;

async function loadModules() {
  const [fs, os, path, url] = await Promise.all([
    importNode<FsModule>("node:fs"),
    importNode<OsModule>("node:os"),
    importNode<PathModule>("node:path"),
    importNode<UrlModule>("node:url"),
  ]);
  const here = path.dirname(url.fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "..", "..");
  const [checkDocsMod, bumpVersionMod] = await Promise.all([
    importNode<CheckDocsModule>(url.pathToFileURL(path.join(repoRoot, "scripts", "check-docs.mjs")).href),
    importNode<BumpVersionModule>(url.pathToFileURL(path.join(repoRoot, "scripts", "bump-version.mjs")).href),
  ]);

  const withTempRepo = (files: Record<string, string>, fn: (dir: string) => void) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odg-scripts-test-"));
    try {
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
      fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  return { fs, path, repoRoot, checkDocsMod, bumpVersionMod, withTempRepo };
}

function buildValidRepoFixture(version = "0.8.15"): Record<string, string> {
  const skillsRs = [
    'pub const BUILTINS: &[(&str, &str)] = &[',
    '    ("code-review", include_str!("../skills/code-review/SKILL.md")),',
    '    ("debugging", include_str!("../skills/debugging/SKILL.md")),',
    "];",
    "",
  ].join("\n");

  const docBody = [
    `当前是 ${version}`,
    "内置二部秘籍：`code-review`、`debugging`。",
    "命令：`/usage` `/files` `/git` `/terminal` `/plugins` `/memory` `/立规矩` `/规矩`。",
    "行内命令超时 30 秒。",
    "",
  ].join("\n");

  return {
    "Cargo.toml": [
      "[workspace]",
      'resolver = "3"',
      'members = ["crates/odg-core", "crates/odg-cli", "src-tauri"]',
      "",
      "[workspace.package]",
      `version = "${version}"`,
      "",
    ].join("\n"),
    "Cargo.lock": [
      "[[package]]",
      'name = "odg-core"',
      `version = "${version}"`,
      "",
      "[[package]]",
      'name = "odg-cli"',
      `version = "${version}"`,
      "",
      "[[package]]",
      'name = "omnidoppelganger"',
      `version = "${version}"`,
      "",
    ].join("\n"),
    "crates/odg-core/Cargo.toml": '[package]\nname = "odg-core"\nversion.workspace = true\n',
    "crates/odg-cli/Cargo.toml": '[package]\nname = "odg-cli"\nversion.workspace = true\n',
    "src-tauri/Cargo.toml": '[package]\nname = "omnidoppelganger"\nversion.workspace = true\n',
    "crates/odg-core/src/skills.rs": skillsRs,
    "package.json": JSON.stringify({ name: "omnidoppelganger", version }, null, 2) + "\n",
    "src-tauri/tauri.conf.json": JSON.stringify({ productName: "OmniDoppelganger", version }, null, 2) + "\n",
    "packaging/arch/PKGBUILD": `pkgname=omnidoppelganger\npkgver=${version.replace(/-/g, "_")}\npkgrel=1\n`,
    "packaging/arch/.SRCINFO": [
      "pkgbase = omnidoppelganger",
      `\tpkgver = ${version.replace(/-/g, "_")}`,
      "\tpkgrel = 1",
      `\tsource = omnidoppelganger-${version.replace(/-/g, "_")}.tar.gz::https://github.com/VoidDel/omnidoppelganger/archive/refs/tags/v${version.replace(/-/g, "_")}.tar.gz`,
      "",
    ].join("\n"),
    "README.md": docBody,
    "doc/user-guide.md": docBody,
    "doc/ROADMAP.md": `## 现状（v${version}）\n`,
    "doc/TOOLS.md": `基线更新至 \`v${version}\`\n支持 \`batch_inspect\` 与 \`read_only\`。\n`,
    "doc/privacy.md": "说明：`auto_update_runtime`、`/v1/models`、`agy`。\n- **Remote & Container (~/.odg/cache/server/)**\n- **外境与容器 (~/.odg/cache/server/)**\n",
    "doc/faq.md": "常见问题。\n",
  };
}

describe("scripts/check-docs.mjs & scripts/bump-version.mjs", () => {
  it("parses BUILTINS skill IDs and ignores commented entries", async () => {
    const { checkDocsMod } = await loadModules();
    const parsed = checkDocsMod.parseBuiltinSkills(`
      pub const BUILTINS: &[(&str, &str)] = &[
        ("code-review", include_str!("a")),
        // ("commented-out", include_str!("b")),
        ("debugging", include_str!("c")),
      ];
    `);
    expect(parsed).toEqual(["code-review", "debugging"]);
  });

  it("checkDocs passes on the real repository and catches drift, stale tokens, and version mismatches in fixtures", async () => {
    const { repoRoot, checkDocsMod, withTempRepo } = await loadModules();
    const real = checkDocsMod.checkDocs({ rootDir: repoRoot });
    expect(real.ok).toBe(true);
    expect(real.errors).toEqual([]);

    const base = buildValidRepoFixture("0.8.15");
    withTempRepo(base, (dir) => {
      const ok = checkDocsMod.checkDocs({ rootDir: dir });
      expect(ok.ok).toBe(true);
    });

    withTempRepo({
      ...base,
      ".github/workflows/release.yml": "tauri_args: --target universal-apple-darwin",
      "doc/privacy.md": base["doc/privacy.md"] + "- **外境与容器自动部署 (~/.odg/cache/server/)**\n",
    }, (dir) => {
      const { errors } = checkDocsMod.checkDocs({ rootDir: dir });
      expect(errors.some((e) => e.includes("remote bootstrap disclosure (中文), found 2"))).toBe(true);
      expect(errors.some((e) => e.includes("Universal macOS"))).toBe(true);
    });

    const broken = {
      ...base,
      "README.md": base["README.md"].replace("当前是 0.8.15", "当前是 0.8.1").replace("`debugging`", ""),
      "doc/privacy.md": `${base["doc/privacy.md"]}\nLegacy ~/.odg/mcp-memory.jsonl\n`,
    };
    withTempRepo(broken, (dir) => {
      const res = checkDocsMod.checkDocs({ rootDir: dir });
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes('claims version "0.8.1"'))).toBe(true);
      expect(res.errors.some((e) => e.includes("missing built-in skill id `debugging`"))).toBe(true);
      expect(res.errors.some((e) => e.includes('mentions removed token "mcp-memory.jsonl"'))).toBe(true);
    });
  });

  it("bumpVersion synchronizes all manifests, Cargo.lock, Arch files, and docs and rejects invalid semver", async () => {
    const { fs, path, bumpVersionMod, checkDocsMod, withTempRepo } = await loadModules();
    const base = buildValidRepoFixture("0.8.15");

    withTempRepo(base, (dir) => {
      const out = bumpVersionMod.bumpVersion({ rootDir: dir, version: "v0.9.0-rc.1" });
      expect(out.version).toBe("0.9.0-rc.1");
      expect(out.touched).toEqual(
        expect.arrayContaining([
          "Cargo.toml",
          "Cargo.lock",
          "package.json",
          "src-tauri/tauri.conf.json",
          "packaging/arch/PKGBUILD",
          "packaging/arch/.SRCINFO",
          "README.md",
          "doc/ROADMAP.md",
          "doc/TOOLS.md",
        ]),
      );

      expect(fs.readFileSync(path.join(dir, "packaging/arch/PKGBUILD"), "utf8")).toContain("pkgver=0.9.0_rc.1");
      expect(fs.readFileSync(path.join(dir, "packaging/arch/.SRCINFO"), "utf8")).toContain("pkgver = 0.9.0_rc.1");
      expect(fs.readFileSync(path.join(dir, "packaging/arch/.SRCINFO"), "utf8")).toContain(
        "omnidoppelganger-0.9.0_rc.1.tar.gz::https://github.com/VoidDel/omnidoppelganger/archive/refs/tags/v0.9.0_rc.1.tar.gz",
      );
      expect(fs.readFileSync(path.join(dir, "Cargo.lock"), "utf8")).toContain('version = "0.9.0-rc.1"');
      expect(checkDocsMod.checkDocs({ rootDir: dir }).ok).toBe(true);

      expect(() => bumpVersionMod.bumpVersion({ rootDir: dir, version: "not-a-semver" })).toThrow(/invalid semantic version/);
    });
  });
});
