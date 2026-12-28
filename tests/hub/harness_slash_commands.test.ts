import { describe, expect, test } from "bun:test";
import type { DiscoveredSkill } from "../../src/core/types.ts";
import { HarnessCatalog } from "../../src/hub/harness_catalog.ts";
import {
  AGY_BUILTIN_SLASH_COMMANDS,
  filterHarnessSlashCommands,
  matchNativeHarnessSlashCommand,
} from "../../src/hub/harness_slash_commands.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { buildComposerSlashEntries } from "../../src/web/components/mangosteen/Composer.tsx";

describe("harness_slash_commands (Tier-B policy)", () => {
  test("filters out MGS core commands and Tier-B blocked commands while deduplicating", () => {
    const filtered = filterHarnessSlashCommands(
      "agy",
      [
        { name: "/goal", description: "Run until goal is done" },
        { name: "GOAL", description: "Duplicate case-insensitive" },
        { name: "plan", description: "AGY plan" },
        { name: "compact", description: "AGY compact" },
        { name: "review", description: "AGY review" },
        { name: "check", description: "AGY check" },
        { name: "swarm", description: "Run a swarm" },
        { name: "schedule", description: "Run on a schedule" },
        { name: "usage", description: "Show usage" },
        { name: "grill-me", description: "Interview me", inputHint: "<topic>" },
        { name: "invalid name with space", description: "bad" },
      ],
      "runtime",
    );

    expect(filtered.map((c) => c.name)).toEqual(["goal", "swarm", "schedule", "usage", "grill-me"]);
    expect(filtered[4]?.inputHint).toBe("<topic>");
    expect(filtered.every((c) => c.source === "runtime")).toBe(true);
  });

  test("matches allowed native slash commands including /swarm and /schedule while rejecting MGS core commands", () => {
    const commands = filterHarnessSlashCommands("agy", AGY_BUILTIN_SLASH_COMMANDS, "builtin");

    expect(matchNativeHarnessSlashCommand("/goal finish migration", commands)).toEqual({
      command: "goal",
      rawUserText: "/goal finish migration",
      isNoArgCommand: false,
    });
    expect(matchNativeHarnessSlashCommand("  /usage  ", commands)).toEqual({
      command: "usage",
      rawUserText: "/usage",
      isNoArgCommand: true,
    });
    expect(matchNativeHarnessSlashCommand("/usage detail", commands)).toEqual({
      command: "usage",
      rawUserText: "/usage detail",
      isNoArgCommand: false,
    });
    expect(matchNativeHarnessSlashCommand("/swarm split work", commands)).toEqual({
      command: "swarm",
      rawUserText: "/swarm split work",
      isNoArgCommand: false,
    });
    expect(matchNativeHarnessSlashCommand("/schedule every 5m", commands)).toEqual({
      command: "schedule",
      rawUserText: "/schedule every 5m",
      isNoArgCommand: false,
    });
    expect(matchNativeHarnessSlashCommand("/plan write spec", commands)).toBeNull();
    expect(matchNativeHarnessSlashCommand("/compact now", commands)).toBeNull();
    expect(matchNativeHarnessSlashCommand("plain text /goal", commands)).toBeNull();
  });

  test("HarnessCatalog seeds AGY commands on cold start, updates idempotently, and preserves runtime commands across refresh", async () => {
    let changes = 0;
    const makeFixtures = (): HarnessInfo[] => [
      {
        id: "agy",
        label: "Antigravity (agy)",
        subscription: "AGY",
        installed: true,
        executable: "/usr/bin/agy",
        models: [{ id: "gemini-4-neon", tier: "sota", source: "detected" }],
        defaultModel: "gemini-4-neon",
        detectedAt: Date.now(),
      },
      {
        id: "codex",
        label: "Codex CLI",
        subscription: "ChatGPT Plus",
        installed: true,
        executable: "/usr/bin/codex",
        models: [{ id: "gpt-5.4", tier: "sota", source: "detected" }],
        defaultModel: "gpt-5.4",
        detectedAt: Date.now(),
      },
    ];

    const catalog = new HarnessCatalog({
      initialHarnesses: makeFixtures(),
      harnessProbe: async () => makeFixtures(),
      onChange: () => {
        changes += 1;
      },
    });

    const initialAgy = catalog.snapshot().find((h) => h.id === "agy");
    expect(initialAgy?.slashCommands?.some((c) => c.name === "goal" && c.source === "builtin")).toBe(true);
    expect(initialAgy?.slashCommands?.some((c) => c.name === "swarm" && c.source === "builtin")).toBe(true);
    expect(catalog.snapshot().find((h) => h.id === "codex")?.slashCommands).toBeUndefined();

    // Runtime ACP update replaces builtin seed and filters only MGS core commands.
    catalog.updateSlashCommands("agy", [
      { name: "goal", description: "Live goal" },
      { name: "swarm", description: "Live swarm" },
      { name: "schedule", description: "Live schedule" },
      { name: "compact", description: "Core compact" },
      { name: "boost", description: "Live boost" },
    ]);
    expect(changes).toBe(1);
    const updatedAgy = catalog.snapshot().find((h) => h.id === "agy");
    expect(updatedAgy?.slashCommands?.map((c) => c.name)).toEqual(["goal", "swarm", "schedule", "boost"]);

    // Identical update does not re-broadcast.
    catalog.updateSlashCommands("agy", [
      { name: "goal", description: "Live goal" },
      { name: "swarm", description: "Live swarm" },
      { name: "schedule", description: "Live schedule" },
      { name: "boost", description: "Live boost" },
    ]);
    expect(changes).toBe(1);

    // Subsequent model probe refresh must keep the runtime slash commands intact.
    await catalog.refresh();
    const afterRefresh = catalog.snapshot().find((h) => h.id === "agy");
    expect(afterRefresh?.slashCommands?.map((c) => c.name)).toEqual(["goal", "swarm", "schedule", "boost"]);
    expect(afterRefresh?.slashCommands?.[0]?.source).toBe("runtime");
  });

  test("buildComposerSlashEntries switches with active harness and deduplicates against core commands & skills", () => {
    const harnesses: HarnessInfo[] = [
      {
        id: "agy",
        label: "Antigravity (agy)",
        subscription: "AGY",
        installed: true,
        executable: "/usr/bin/agy",
        models: [{ id: "gemini-4-neon", tier: "sota", source: "detected" }],
        defaultModel: "gemini-4-neon",
        detectedAt: Date.now(),
        slashCommands: [
          { name: "goal", description: "Run until goal completes", source: "runtime" },
          { name: "usage", description: "Show token usage", source: "runtime" },
          { name: "coss", description: "Duplicate skill from AGY", source: "runtime" },
          { name: "swarm", description: "Should still be blocked defensively", source: "runtime" },
        ],
      },
      {
        id: "codex",
        label: "Codex CLI",
        subscription: "ChatGPT Plus",
        installed: true,
        executable: "/usr/bin/codex",
        models: [{ id: "gpt-5.4", tier: "sota", source: "detected" }],
        defaultModel: "gpt-5.4",
        detectedAt: Date.now(),
      },
    ];
    const skills: DiscoveredSkill[] = [
      { name: "coss", description: "coss UI components", path: "/repo/.agents/skills/coss/SKILL.md", source: "project" },
    ];

    const agyEntries = buildComposerSlashEntries({
      isGeneral: false,
      skills,
      harnessId: "agy",
      harnesses,
      query: "",
    });
    expect(agyEntries.map((e) => `${e.kind}:${e.id}`)).toEqual([
      "command:plan",
      "command:ask",
      "command:review",
      "command:check",
      "command:compact",
      "harness:goal",
      "harness:usage",
      "harness:swarm",
      "skill:coss",
    ]);
    expect(agyEntries.find((e) => e.id === "goal")?.insertText).toBe("/goal ");
    expect(agyEntries.find((e) => e.id === "usage")?.insertText).toBe("/usage");
    expect(agyEntries.find((e) => e.id === "goal")?.badge).toBe("AGY");

    const codexEntries = buildComposerSlashEntries({
      isGeneral: false,
      skills,
      harnessId: "codex",
      harnesses,
      query: "",
    });
    expect(codexEntries.map((e) => `${e.kind}:${e.id}`)).toEqual([
      "command:plan",
      "command:ask",
      "command:review",
      "command:check",
      "command:compact",
      "skill:coss",
    ]);

    const generalAgyEntries = buildComposerSlashEntries({
      isGeneral: true,
      skills,
      harnessId: "agy",
      harnesses,
      query: "go",
    });
    expect(generalAgyEntries.map((e) => `${e.kind}:${e.id}`)).toEqual(["harness:goal"]);
  });
});
