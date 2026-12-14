// Apex rewrites some characters when it passes text between steps: \" loses its backslash, $& is expanded, {{ starts a template.
// Writing them as \u codes keeps the JSON identical in meaning and leaves nothing to rewrite.
const CODES = { '\\"': '\\u0022', '\\\\': '\\u005c', $: '\\u0024', '{{': '{\\u007b' };
export const safeJson = (value) => JSON.stringify(value).replace(/\\"|\\\\|\$|\{\{/g, (found) => CODES[found]);
