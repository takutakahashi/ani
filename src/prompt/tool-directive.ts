import type { PromptPart } from "@/src/prompt/normalize";

export function findToolDirective(parts: PromptPart[]): string | undefined {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const match = /^\s*tool\s*\(\s*([^()]*)\s*\)\s*$/i.exec(parts[index].rawText);
    const commandId = match?.[1].trim();
    if (commandId !== undefined && commandId.length > 0) return commandId;
  }
  return undefined;
}
