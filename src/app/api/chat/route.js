// OLLAMA SERVER (role 2 of the map at the top of open-sse/services/ollamaServer.js): POST /api/chat.
import { handleOllamaChat, ollamaPreflight } from "@/sse/handlers/ollamaServer.js";

export const OPTIONS = ollamaPreflight;
export const POST = handleOllamaChat;
