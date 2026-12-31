import { isolateAudio } from "@/sse/handlers/elevenlabsIsolation.js";
import { nativeOptions } from "@/sse/services/nativeModelRequest.js";

export const OPTIONS = nativeOptions;
export const POST = request => isolateAudio(request, false);
