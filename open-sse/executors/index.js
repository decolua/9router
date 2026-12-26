import { AntigravityExecutor } from "./antigravity.js";
import { AzureExecutor } from "./azure.js";
import { BedrockExecutor } from "./bedrock.js";
import { GeminiCLIExecutor } from "./gemini-cli.js";
import { GeminiWebExecutor } from "./gemini-web.js";
import { GeminiFreeExecutor } from "./gemini-free.js";
import { GithubExecutor } from "./github.js";
import { IFlowExecutor } from "./iflow.js";
import { QoderExecutor } from "./qoder.js";
import { KiroExecutor } from "./kiro.js";
import { KimchiExecutor } from "./kimchi.js";
import { CodexExecutor } from "./codex.js";
import { CursorExecutor } from "./cursor.js";
import { VertexExecutor } from "./vertex.js";
import { OpenCodeExecutor } from "./opencode.js";
import { OpenCodeGoExecutor } from "./opencode-go.js";
import { OpenCodeZenExecutor } from "./opencode-zen.js";
import { OpenCodeV2Executor } from "./opencodeV2.js";
import { OpenCodeLaneExecutor } from "./opencodeLane.js";
import { GrokCliExecutor } from "./grok-cli.js";
import { OllamaLocalExecutor } from "./ollama-local.js";
import { CommandCodeExecutor } from "./commandcode.js";
import { XiaomiTokenplanExecutor } from "./xiaomi-tokenplan.js";
import { XiaomiMimoExecutor } from "./xiaomi-mimo.js";
import { MimoFreeExecutor } from "./mimo-free.js";
import { CodeBuddyExecutor } from "./codebuddy-cn.js";
import { CodeBuddyIntlExecutor } from "./codebuddy-intl.js";
import TraeExecutor from "./trae.js";
import ZedExecutor from "./zed.js";
import WindsurfExecutor from "./windsurf.js";
import { DefaultExecutor } from "./default.js";
import { MinimaxCodeExecutor } from "./minimax-code.js";
import { DevinCliExecutor } from "./devin-cli.js";
import { DeepSeekWebExecutor } from "./deepseek-web.js";
import { ZCodeExecutor } from "./zcode.js";
import { GrokWebExecutor } from "./grok-web.js";
import { PerplexityWebExecutor } from "./perplexity-web.js";
import { MuseWebExecutor } from "./muse-web.js";
import { VeoAiFreeWebExecutor } from "./veoaifree-web.js";
import { UcWebExecutor } from "./uc-web.js";
import { ChatGptWebExecutor } from "./chatgpt-web.js";
import { ArenaAIExecutor } from "./arena-ai.js";
import { KimiWebExecutor } from "./kimi-web.js";
import { FreebuffCodeExecutor } from "./freebuff-code.js";
import { KiloFreeExecutor } from "./kilo-free.js";
import { WametaExecutor } from "./wameta.js";
import { FreePiExecutor } from "./freepi.js";
import { AwsQuickExecutor } from "./aws-quick.js";
import { JetBrainsExecutor } from "./jetbrains.js";
import { ClaudeExecutor } from "./claude.js";
import { ChatGptExecutor } from "./chatgpt.js";
import { GoogleAiPlanExecutor } from "./google-ai-plan.js";
import { KimiExecutor } from "./kimi.js";
import { MistralExecutor } from "./mistral.js";
import { AdcodeExecutor } from "./adcode.js";
import { GptMeExecutor } from "./gptme.js";
import { VeniceExecutor } from "./venice.js";

const executors = {
  antigravity: new AntigravityExecutor(),
  claude: new ClaudeExecutor(),
  chatgpt: new ChatGptExecutor(),
  "google-ai-plan": new GoogleAiPlanExecutor(),
  kimi: new KimiExecutor(),
  mistral: new MistralExecutor(),
  adcode: new AdcodeExecutor(),
  adc: new AdcodeExecutor(),
  gptme: new GptMeExecutor(),
  gm: new GptMeExecutor(),
  venice: new VeniceExecutor(),
  "venice-ai": new VeniceExecutor(),
  veniceai: new VeniceExecutor(),
  azure: new AzureExecutor(),
  "gc": new GeminiCLIExecutor(),
  "gemini-cli": new GeminiCLIExecutor(), // legacy alias, no dashes in canonical id
  "gweb": new GeminiWebExecutor(),
  "gemini-web": new GeminiWebExecutor(), // legacy alias, no dashes in canonical id
  "gfree": new GeminiFreeExecutor(),
  "gemini-free": new GeminiFreeExecutor(), // legacy alias, no dashes in canonical id
  "gemini-cookie": new GeminiWebExecutor(),
  github: new GithubExecutor(),
  iflow: new IFlowExecutor(),
  qoder: new QoderExecutor(),
  "qdcn": new QoderExecutor("qdcn"),
  "qoder-cn": new QoderExecutor("qdcn"), // legacy alias, no dashes in canonical id
  kiro: new KiroExecutor(),
  kimchi: new KimchiExecutor(),
  codex: new CodexExecutor(),
  cursor: new CursorExecutor(),
  cu: new CursorExecutor(), // Alias for cursor
  vertex: new VertexExecutor("vertex"),
  "vxp": new VertexExecutor("vxp"),
  "vertex-partner": new VertexExecutor("vxp"), // legacy alias, no dashes in canonical id
  opencode: new OpenCodeLaneExecutor("opencode"),
  oc: new OpenCodeLaneExecutor("opencode"),
  "ocg": new OpenCodeGoExecutor(),
  "opencode-go": new OpenCodeGoExecutor(), // legacy alias, no dashes in canonical id
  "ocz": new OpenCodeZenExecutor(),
  "opencode-zen": new OpenCodeZenExecutor(), // legacy alias, no dashes in canonical id
  "oc2": new OpenCodeLaneExecutor("oc2"),
  "opencode-v2": new OpenCodeLaneExecutor("oc2"), // legacy alias, no dashes in canonical id
  "gcli": new GrokCliExecutor(),
  "grok-cli": new GrokCliExecutor(), // legacy alias, no dashes in canonical id
  gb: new GrokCliExecutor(), // Alias (Grok Build)
  "ollamalocal": new OllamaLocalExecutor(),
  "ollama-local": new OllamaLocalExecutor(), // legacy alias, no dashes in canonical id
  commandcode: new CommandCodeExecutor(),
  "xmtp": new XiaomiTokenplanExecutor(),
  "xiaomi-tokenplan": new XiaomiTokenplanExecutor(), // legacy alias, no dashes in canonical id
  "mimo": new XiaomiMimoExecutor(),
  "xiaomi-mimo": new XiaomiMimoExecutor(), // legacy alias, no dashes in canonical id
  mimocode: new MimoFreeExecutor(), // MiMoCode free channel (anonymous JWT)
  "mimocode-free": new MimoFreeExecutor(), // Alias for mimocode
  mmf: new MimoFreeExecutor(), // Retired id for the same channel
  "mmfree": new MimoFreeExecutor(),
  "mimo-free": new MimoFreeExecutor(), // legacy alias, no dashes in canonical id
  "cbcn": new CodeBuddyExecutor(),
  "codebuddy-cn": new CodeBuddyExecutor(), // legacy alias, no dashes in canonical id
  "cbai": new CodeBuddyIntlExecutor(),
  "codebuddy-intl": new CodeBuddyIntlExecutor(), // legacy alias, no dashes in canonical id
  trae: new TraeExecutor(),
  zed: new ZedExecutor(),
  windsurf: new WindsurfExecutor(),
  "mm": new MinimaxCodeExecutor("mm"),
  "minimax-code": new MinimaxCodeExecutor("mm"), // legacy alias, no dashes in canonical id
  "mmg": new MinimaxCodeExecutor("mmg"),
  "minimax-code-global": new MinimaxCodeExecutor("mmg"), // legacy alias, no dashes in canonical id
  "dv": new DevinCliExecutor(),
  "devin-cli": new DevinCliExecutor(), // legacy alias, no dashes in canonical id
  bedrock: new BedrockExecutor(),
  br: new BedrockExecutor(), // Alias for bedrock
  // Second Bedrock entry for xAI's Grok, which speaks OpenAI Chat Completions rather than the
  // Anthropic Messages format. Same executor, different registry transport format — the pattern
  // vertex / vxp already uses.
  "brx": new BedrockExecutor("brx"),
  "bedrock-xai": new BedrockExecutor("brx"), // legacy alias, no dashes in canonical id
  "dsw": new DeepSeekWebExecutor(),
  "deepseek-web": new DeepSeekWebExecutor(), // legacy alias, no dashes in canonical id
  "deepseek-cookie": new DeepSeekWebExecutor(),
  zcode: new ZCodeExecutor(),
  zc: new ZCodeExecutor(),
  "gw": new GrokWebExecutor(),
  "grok-web": new GrokWebExecutor(), // legacy alias, no dashes in canonical id
  "pw": new PerplexityWebExecutor(),
  "perplexity-web": new PerplexityWebExecutor(), // legacy alias, no dashes in canonical id
  "mu": new MuseWebExecutor(),
  "muse-web": new MuseWebExecutor(), // legacy alias, no dashes in canonical id
  "veoaifreeweb": new VeoAiFreeWebExecutor(),
  "veoaifree-web": new VeoAiFreeWebExecutor(), // legacy alias, no dashes in canonical id
  "veo-free": new VeoAiFreeWebExecutor(), // Alias
  "uc": new UcWebExecutor(),
  "uc-web": new UcWebExecutor(), // legacy alias, no dashes in canonical id
  "cg": new ChatGptWebExecutor(),
  "chatgpt-web": new ChatGptWebExecutor(), // legacy alias, no dashes in canonical id
  "arena": new ArenaAIExecutor(),
  "arena-ai": new ArenaAIExecutor(), // legacy alias, no dashes in canonical id
  lmsys: new ArenaAIExecutor(),
  "arena-web": new ArenaAIExecutor(),
  "kweb": new KimiWebExecutor(),
  "kimi-web": new KimiWebExecutor(), // legacy alias, no dashes in canonical id
  "kimi-cookie": new KimiWebExecutor(),
  freebuffcode: new FreebuffCodeExecutor(),
  fbcode: new FreebuffCodeExecutor(), // short prefix
  "freebuff-code": new FreebuffCodeExecutor(), // dash alias
  kfree: new KiloFreeExecutor(),
  "kilo-free": new KiloFreeExecutor(),
  wameta: new WametaExecutor(),
  freepi: new FreePiExecutor(),
  "aq": new AwsQuickExecutor(),
  "aws-quick": new AwsQuickExecutor(), // legacy alias, no dashes in canonical id
  jetbrains: new JetBrainsExecutor(),
};

const defaultCache = new Map();

export function getExecutor(provider) {
  if (executors[provider]) return executors[provider];
  if (!defaultCache.has(provider)) defaultCache.set(provider, new DefaultExecutor(provider));
  return defaultCache.get(provider);
}

export function hasSpecializedExecutor(provider) {
  return !!executors[provider];
}

export { BaseExecutor } from "./base.js";
export { AntigravityExecutor } from "./antigravity.js";
export { AzureExecutor } from "./azure.js";
export { BedrockExecutor } from "./bedrock.js";
export { GeminiCLIExecutor } from "./gemini-cli.js";
export { GeminiWebExecutor } from "./gemini-web.js";
export { GithubExecutor } from "./github.js";
export { IFlowExecutor } from "./iflow.js";
export { QoderExecutor } from "./qoder.js";
export { KiroExecutor } from "./kiro.js";
export { KimchiExecutor } from "./kimchi.js";
export { CodexExecutor } from "./codex.js";
export { CursorExecutor } from "./cursor.js";
export { VertexExecutor } from "./vertex.js";
export { DefaultExecutor } from "./default.js";
export { OpenCodeExecutor } from "./opencode.js";
export { OpenCodeGoExecutor } from "./opencode-go.js";
export { OpenCodeZenExecutor } from "./opencode-zen.js";
export { OpenCodeV2Executor } from "./opencodeV2.js";
export { OpenCodeLaneExecutor } from "./opencodeLane.js";
export { GrokCliExecutor } from "./grok-cli.js";
export { OllamaLocalExecutor } from "./ollama-local.js";
export { CommandCodeExecutor } from "./commandcode.js";
export { XiaomiTokenplanExecutor } from "./xiaomi-tokenplan.js";
export { XiaomiMimoExecutor } from "./xiaomi-mimo.js";
export { MimoFreeExecutor } from "./mimo-free.js";
export { CodeBuddyExecutor } from "./codebuddy-cn.js";
export { CodeBuddyIntlExecutor } from "./codebuddy-intl.js";
export { default as TraeExecutor } from "./trae.js";
export { default as ZedExecutor } from "./zed.js";
export { default as WindsurfExecutor } from "./windsurf.js";
export { DevinCliExecutor } from "./devin-cli.js";
export { DeepSeekWebExecutor } from "./deepseek-web.js";
export { ZCodeExecutor } from "./zcode.js";
export { GrokWebExecutor } from "./grok-web.js";
export { PerplexityWebExecutor } from "./perplexity-web.js";
export { MuseWebExecutor } from "./muse-web.js";
export { VeoAiFreeWebExecutor } from "./veoaifree-web.js";
export { UcWebExecutor } from "./uc-web.js";
export { ChatGptWebExecutor } from "./chatgpt-web.js";
export { ArenaAIExecutor } from "./arena-ai.js";
export { KimiWebExecutor } from "./kimi-web.js";
export { FreebuffCodeExecutor } from "./freebuff-code.js";
export { FreePiExecutor } from "./freepi.js";
export { AwsQuickExecutor } from "./aws-quick.js";
export { JetBrainsExecutor } from "./jetbrains.js";
export { AdcodeExecutor } from "./adcode.js";
export { GptMeExecutor } from "./gptme.js";
export { VeniceExecutor } from "./venice.js";
