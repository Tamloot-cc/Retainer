export const joined = (parts: (string | false | undefined)[]) => parts.filter(Boolean).join('\n\n');
