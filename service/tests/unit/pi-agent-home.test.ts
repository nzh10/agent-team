import * as fs from "node:fs";
import * as path from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import {
  DEFAULT_PI_SUBAGENTS_CONFIG,
  DEFAULT_SUBAGENT_TOOL_DESCRIPTION,
  prepareControlledPiAgentHome,
  resolveBundledAcpEntry,
} from "../../src/session/pi-agent-home";
import { yaatLayout } from "../../src/storage/layout";
import { testDirectory } from "./helpers/temp-directory";

it("loads host skills and override instructions in managed Pi and removes obsolete links", async () => {
  const root = testDirectory("pi-agent-home-");
  const source = path.join(root, "agent");
  const cwd = path.join(root, "repo");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  const skillDir = path.join(source, "skills", "sample");
  const override = "AGENTS.override.md";
  const obsolete = "AGENTS.local.md";
  // Windows junctions are available independently of the privilege for file symlinks.
  const fileLinks = process.platform !== "win32";
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(cwd);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: sample\ndescription: Sample host skill\n---\nHost skill content.\n",
  );
  fs.writeFileSync(path.join(source, obsolete), "Obsolete host file");
  fs.writeFileSync(path.join(cwd, "AGENTS.md"), "Repository instructions");
  if (fileLinks) {
    fs.writeFileSync(path.join(source, override), "Host override");
    fs.writeFileSync(path.join(source, "AGENTS.md"), "Host default");
    fs.symlinkSync(path.join(source, obsolete), path.join(dir, obsolete), "file");
  }

  const prepare = () => prepareControlledPiAgentHome({}, instance, source);
  expect(prepare().piAgentDir).toBe(dir);
  expect(fs.lstatSync(path.join(dir, obsolete), { throwIfNoEntry: false })).toBeUndefined();
  const resources = new DefaultResourceLoader({ cwd, agentDir: dir });
  await resources.reload();
  expect(resources.getSkills().skills.map((skill) => skill.name)).toContain("sample");
  expect(resources.getAgentsFiles().agentsFiles.map((file) => file.content)).toEqual([
    ...(fileLinks ? ["Host override"] : []),
    "Repository instructions",
  ]);
  for (const name of fileLinks ? ["skills", override] : ["skills"])
    expect(fs.lstatSync(path.join(dir, name)).isSymbolicLink()).toBe(true);

  fs.rmSync(path.join(source, "skills"), { recursive: true });
  if (fileLinks) fs.unlinkSync(path.join(source, override));
  prepare();
  for (const name of ["skills", override])
    expect(fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })).toBeUndefined();
  await resources.reload();
  expect(resources.getSkills().skills.map((skill) => skill.name)).not.toContain("sample");
  expect(resources.getAgentsFiles().agentsFiles.map((file) => file.content)).toEqual([
    ...(fileLinks ? ["Host default"] : []),
    "Repository instructions",
  ]);
  expect(fs.readFileSync(path.join(source, obsolete), "utf8")).toBe("Obsolete host file");
});

it("preserves existing managed skills and override when the host has both", () => {
  const root = testDirectory("pi-agent-home-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  for (const [home, value] of [
    [source, "Host"],
    [dir, "Managed"],
  ]) {
    fs.mkdirSync(path.join(home, "skills"), { recursive: true });
    fs.writeFileSync(path.join(home, "skills", "SKILL.md"), value);
    fs.writeFileSync(path.join(home, "AGENTS.override.md"), value);
  }
  const obsolete = path.join(dir, "AGENTS.local.md");
  fs.writeFileSync(obsolete, "Existing regular file");
  prepareControlledPiAgentHome({}, instance, source);
  expect(fs.readFileSync(path.join(dir, "skills", "SKILL.md"), "utf8")).toBe("Managed");
  expect(fs.readFileSync(path.join(dir, "AGENTS.override.md"), "utf8")).toBe("Managed");
  expect(fs.readFileSync(obsolete, "utf8")).toBe("Existing regular file");
});

it("merges host pi-subagents config overrides into a managed regular file and falls back to bundled tool description when host copy is removed", () => {
  if (process.platform === "win32") return;
  const root = testDirectory("pi-agent-home-subagent-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  const subCfg = path.join("extensions", "subagent", "config.json");
  const desc = "subagent-tool-description.md";
  fs.mkdirSync(path.join(source, "extensions", "subagent"), { recursive: true });
  fs.writeFileSync(path.join(source, subCfg), '{"waitTool":true}\n');
  fs.writeFileSync(path.join(source, desc), "{{compactDescription}}\n");
  // Unmanaged sibling extensions must not be linked into the managed Pi home.
  fs.writeFileSync(path.join(source, "extensions", "unrelated.ts"), "export {};\n");

  prepareControlledPiAgentHome({}, instance, source);
  expect(fs.lstatSync(path.join(dir, subCfg)).isSymbolicLink()).toBe(false);
  expect(fs.lstatSync(path.join(dir, subCfg)).isFile()).toBe(true);
  expect(JSON.parse(fs.readFileSync(path.join(dir, subCfg), "utf8"))).toEqual({
    ...DEFAULT_PI_SUBAGENTS_CONFIG,
    waitTool: true,
  });
  expect(fs.readFileSync(path.join(source, subCfg), "utf8")).toBe('{"waitTool":true}\n');
  expect(fs.lstatSync(path.join(dir, desc)).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(path.join(dir, desc), "utf8")).toBe("{{compactDescription}}\n");
  expect(
    fs.lstatSync(path.join(dir, "extensions", "unrelated.ts"), { throwIfNoEntry: false }),
  ).toBeUndefined();

  fs.unlinkSync(path.join(source, subCfg));
  fs.unlinkSync(path.join(source, desc));
  prepareControlledPiAgentHome({}, instance, source);
  expect(JSON.parse(fs.readFileSync(path.join(dir, subCfg), "utf8"))).toEqual(
    DEFAULT_PI_SUBAGENTS_CONFIG,
  );
  expect(fs.lstatSync(path.join(dir, desc)).isSymbolicLink()).toBe(false);
  expect(fs.lstatSync(path.join(dir, desc)).isFile()).toBe(true);
  expect(fs.readFileSync(path.join(dir, desc), "utf8")).toBe(DEFAULT_SUBAGENT_TOOL_DESCRIPTION);
});

it("refuses a linked extensions/subagent parent directory before unlinking a host config symlink", () => {
  if (process.platform === "win32") return;
  const root = testDirectory("pi-agent-home-linked-parent-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  const hostSubDir = path.join(source, "extensions", "subagent");
  fs.mkdirSync(hostSubDir, { recursive: true });
  const realHostTarget = path.join(root, "real-subagent-config.json");
  fs.writeFileSync(realHostTarget, '{"waitTool":true}\n');
  const hostLink = path.join(hostSubDir, "config.json");
  fs.symlinkSync(realHostTarget, hostLink, "file");

  fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
  fs.symlinkSync(hostSubDir, path.join(dir, "extensions", "subagent"), "junction");

  expect(() => prepareControlledPiAgentHome({}, instance, source)).toThrow(
    "Expected a private directory",
  );
  expect(fs.lstatSync(hostLink).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(realHostTarget, "utf8")).toBe('{"waitTool":true}\n');
});

it("loads bundled ACP without provisioning a provider profile or mapping host login", () => {
  const root = testDirectory("pi-agent-home-acp-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const provider = "antigravity-acp-provider";
  const hostLogin = path.join(source, provider, "gemini");
  fs.mkdirSync(hostLogin, { recursive: true });
  const hostProfile = path.join(source, provider, "config.json");
  fs.writeFileSync(hostProfile, '{"permissions":"default"}');

  const prepare = () => prepareControlledPiAgentHome({}, instance, source);
  const home = prepare();
  expect(home.resolvedPackages.piAntigravityEntryPath).toBe(resolveBundledAcpEntry());
  expect(fs.existsSync(path.join(home.piAgentDir, provider))).toBe(false);

  const existing = path.join(home.piAgentDir, provider, "config.json");
  fs.mkdirSync(path.dirname(existing));
  fs.writeFileSync(existing, "{");
  expect(prepare().resolvedPackages.piAntigravityEntryPath).toBe(resolveBundledAcpEntry());
  expect(fs.readFileSync(existing, "utf8")).toBe("{");
  expect(fs.readFileSync(hostProfile, "utf8")).toBe('{"permissions":"default"}');
});
