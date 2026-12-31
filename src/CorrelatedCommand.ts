import type { ActionRequest } from './GameStateHub';

const marker = 'zilch-action:';
export function stampCommand(command: string, request: ActionRequest): string {
  return `${command}\n||${marker}v1:${Buffer.from(JSON.stringify(request)).toString('base64url')}||`;
}

/** A malformed stamp is never downgraded to an ordinary game command. */
export function parseCommand(content: string): { command: string; request: ActionRequest } | null | 'invalid' {
  if (!content.includes(marker)) return null;
  if (content.length > 4096) return 'invalid';
  const match = /^([^\r\n]+)\n\|\|zilch-action:v1:([A-Za-z0-9_-]+)\|\|$/.exec(content);
  if (!match) return 'invalid';
  try {
    const request = JSON.parse(Buffer.from(match[2], 'base64url').toString('utf8'));
    if (!request || typeof request !== 'object') return 'invalid';
    return { command: match[1], request };
  } catch { return 'invalid'; }
}
