/** Fixed handoff request shared by the helper and the official window bridge. */
export const summaryPrompt: string;
/** Fixed continuation request for an interrupted turn in the same conversation. */
export const recoveryPrompt: string;
/** Derives the same per-window recovery file key on both sides of the bridge. */
export function recoveryWorkspaceKey(home: string, logDirectory: string, workspaceFile: string, folders: string[]): string;
