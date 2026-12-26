import { authenticateRealtimeRequest, getRealtimeProviderAccess, isRealtimeEventAllowed } from "../services/realtimeAccess.js";
import { getGeminiLiveToken } from "../services/geminiLiveTokens.js";
import { rememberOpenAIVoiceSession, resolveOpenAIVoiceSession } from "../services/realtimeSessions.js";
import { createRealtimeUpgrade } from "../services/realtimeTransport.js";

export function installRealtimeUpgrade() {
  globalThis[Symbol.for("9router.realtimeUpgrade")] = createRealtimeUpgrade({
    authenticate: authenticateRealtimeRequest,
    getAccess: getRealtimeProviderAccess,
    getGeminiToken: getGeminiLiveToken,
    getSessionAccess: resolveOpenAIVoiceSession,
    rememberSession: rememberOpenAIVoiceSession,
    isEventAllowed: isRealtimeEventAllowed,
  });
}
