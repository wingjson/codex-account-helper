import type { Capabilities } from "../contracts";

// Preserve family aliases. Versioned choices follow the Active rows at
// https://platform.claude.com/docs/en/about-claude/model-deprecations (2026-12-24).
export const claudeModelIds: readonly string[] = [
  "haiku", "sonnet", "opus", "fable",
  "claude-sonnet-5-6", "claude-opus-5-6", "claude-haiku-5-5", "claude-fable-5-2",
  "claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6",
  "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6",
  "claude-haiku-4-5-20251001", "claude-fable-5-1", "claude-fable-5",
  "claude-mythos-5-2", "claude-mythos-5-1", "claude-mythos-5",
];

/** Narrow the CLI's effort levels for pinned older models. Account access is checked by the provider. */
export function claudeModels(cliEfforts: string[]): Capabilities["models"] {
  return claudeModelIds.map(id => {
    if (id === "claude-haiku-4-5-20251001") {return { id, efforts: [] };}
    const legacy = id === "claude-sonnet-4-6" || id === "claude-opus-4-6";
    return { id, efforts: legacy ? cliEfforts.filter(level => level !== "xhigh") : cliEfforts };
  });
}
