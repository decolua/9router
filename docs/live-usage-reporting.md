# Live audio usage

Gemini Live transcription stores the last usage snapshot for each completed request in the existing usage history. The record uses the caller's router key, model, connection and endpoint. Clients receive the same transcript. No audio or transcript is copied into usage records.

The normalizer also accepts OpenAI Realtime counters. Costs use the configured model rates, including cached input where available. Missing pricing can result in zero recorded cost. These amounts are estimates. No usage is inferred from audio duration or client fields.

[Gemini Live usage metadata](https://ai.google.dev/api/live)
