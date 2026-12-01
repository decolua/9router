import { randomUUID } from "node:crypto";
import { doubaoDebug, doubaoError } from "./doubaoDebug.js";

function chunk(model, delta, finishReason = null) {
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function reasoningDelta(state, value) {
  if (!value) return null;
  if (value === state.lastReasoningTitle) return null;
  const output = state.lastReasoningTitle && value.startsWith(state.lastReasoningTitle)
    ? value.slice(state.lastReasoningTitle.length)
    : value;
  state.lastReasoningTitle = value;
  return output || null;
}

export function transformDoubaoStream(upstreamBody, { signal, heartbeatMs = 15000, model = "dbw" } = {}) {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  const state = {
    sawChunkDelta: false,
    sawContent: false,
    lastReasoningTitle: "",
    finished: false,
    conversationId: "",
    sectionId: "",
    frames: 0,
    parseFailures: 0,
    events: {},
    contentChars: 0,
    reasoningChars: 0,
  };
  let buffer = "";
  let cancelled = false;
  let heartbeat;

  return new ReadableStream({
    start(controller) {
      const cleanup = () => {
        clearInterval(heartbeat);
        signal?.removeEventListener("abort", abort);
        void reader.cancel().catch(() => {});
      };
      const emit = (delta, finishReason = null) => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk(model, delta, finishReason))}\n\n`));
      };
      const finish = () => {
        if (state.finished || cancelled) return;
        state.finished = true;
        if (!state.sawContent) emit({ content: "(空响应)" });
        emit({}, "stop");
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
        cleanup();
        doubaoDebug("stream.finish", {
          model,
          frames: state.frames,
          events: state.events,
          parseFailures: state.parseFailures,
          contentChars: state.contentChars,
          reasoningChars: state.reasoningChars,
          sawChunkDelta: state.sawChunkDelta,
          sawContent: state.sawContent,
          hasConversationId: Boolean(state.conversationId),
          hasSectionId: Boolean(state.sectionId),
        });
      };
      const parseFrame = (frame) => {
        let event = "";
        const dataLines = [];
        for (const line of frame.split(/\r?\n/)) {
          if (!line || line.startsWith(":")) continue;
          const separator = line.indexOf(":");
          const field = separator === -1 ? line : line.slice(0, separator);
          let value = separator === -1 ? "" : line.slice(separator + 1);
          if (value.startsWith(" ")) value = value.slice(1);
          if (field === "event") event = value;
          if (field === "data") dataLines.push(value);
        }
        if (!event || dataLines.length === 0) return;
        state.frames += 1;
        state.events[event] = (state.events[event] || 0) + 1;
        let data;
        try {
          data = JSON.parse(dataLines.join("\n"));
        } catch {
          state.parseFailures += 1;
          return;
        }
        if (!data || typeof data !== "object") return;

        if (event === "CHUNK_DELTA" && data.text) {
          state.sawChunkDelta = true;
          state.sawContent = true;
          state.contentChars += data.text.length;
          emit({ content: data.text });
        } else if (event === "STREAM_CHUNK") {
          for (const op of data.patch_op || []) {
            for (const block of op?.patch_value?.content_block || []) {
              if (block.block_type === 10000 && !state.sawChunkDelta && block.content?.text_block?.text) {
                state.sawContent = true;
                state.contentChars += block.content.text_block.text.length;
                emit({ content: block.content.text_block.text });
              }
              if (block.block_type === 10040) {
                const thinking = block.content?.thinking_block;
                const delta = reasoningDelta(state, thinking?.streaming_title || thinking?.finish_title || "");
                if (delta) {
                  state.reasoningChars += delta.length;
                  emit({ reasoning_content: delta });
                }
              }
            }
          }
        } else if (event === "SSE_ACK") {
          state.conversationId = data.ack_client_meta?.conversation_id || "";
          state.sectionId = data.ack_client_meta?.section_id || "";
        } else if (event === "SSE_REPLY_END") {
          if (!state.sawContent && data.msg_finish_attr?.brief) {
            state.sawContent = true;
            state.contentChars += data.msg_finish_attr.brief.length;
            emit({ content: data.msg_finish_attr.brief });
          }
          finish();
        } else if (event === "STREAM_ERROR") {
          doubaoDebug("stream.error_event", { model, event, data });
        }
      };
      const consume = (text) => {
        buffer += text;
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
          parseFrame(buffer.slice(0, boundary.index));
          buffer = buffer.slice(boundary.index + boundary[0].length);
          if (state.finished || cancelled) break;
        }
      };
      const pump = async () => {
        try {
          while (!state.finished && !cancelled) {
            const { done, value } = await reader.read();
            if (cancelled || state.finished) return;
            if (done) {
              if (buffer) parseFrame(buffer);
              finish();
              return;
            }
            consume(decoder.decode(value, { stream: true }));
          }
        } catch (error) {
          if (cancelled || state.finished) return;
          doubaoError("stream.fail", error, { model, frames: state.frames });
          cleanup();
          controller.error(error);
        }
      };
      function abort() {
        if (state.finished || cancelled) return;
        cancelled = true;
        doubaoDebug("stream.abort", { model, frames: state.frames });
        cleanup();
        controller.close();
      }

      emit({ role: "assistant" });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      heartbeat = setInterval(() => {
        if (!state.finished && !cancelled) controller.enqueue(new TextEncoder().encode(": ping\n\n"));
      }, heartbeatMs);
      void pump();
    },
    cancel() {
      cancelled = true;
      doubaoDebug("stream.cancel", { model, frames: state.frames });
      clearInterval(heartbeat);
      signal?.removeEventListener("abort", abort);
      void reader.cancel().catch(() => {});
    },
  });
}
