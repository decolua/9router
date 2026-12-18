import fs from 'node:fs';
import path from 'node:path';

// Operator-owned evidence profile, opt-in per combo. No catalog guesses and no DB writes.
export function eligibleModels(models, body, comboName) {
  const file = process.env.NINEROUTER_VERIFIED_CAPABILITIES;
  if (!file || !path.isAbsolute(file)) return models;
  let profile;
  try { if (fs.statSync(file).size > 1024 * 1024) return []; profile = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return []; }
  const contract = profile.combos?.[comboName];
  if (!contract) return models;
  return models.filter(member => {
    const c = contract[member];
    if (!c || !c.evidence || !c.text || (body.stream && !c.streaming)) return false;
    if (body.tools?.length && !c.tools) return false;
    if (body.tools?.length > 1 && !c.multipleTools) return false;
    if (body.messages?.some(m => m.role === 'tool') && !c.toolContinuation) return false;
    if ((body.reasoning_effort || body.thinking || body.reasoning || body.enable_thinking) && !c.reasoning) return false;
    if (body.response_format && !c.structuredOutput) return false;
    if (body.messages?.some(m => Array.isArray(m.content) && m.content.some(p => p.type !== 'text')) && !c.media) return false;
    const budget = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
    if (budget && (!c.maxOutput || budget > c.maxOutput)) return false;
    const contextBytes = Buffer.byteLength(JSON.stringify(body.messages || []));
    if (!c.maxContextBytes || contextBytes > c.maxContextBytes) return false;
    return true;
  });
}
