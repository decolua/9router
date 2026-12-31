# Multichannel Deepgram transcription

POST multipart file, model=deepgram/nova-3 and multichannel=true to /v1/audio/transcriptions. Each entry in channels contains a zero-based channel index, text, and provider confidence and timed words when available. Silent channels keep their index. The top-level text joins non-empty transcripts in channel order, without inferring speaker identities or turn order.

Omit multichannel for the existing text-only response.

[Deepgram multichannel](https://developers.deepgram.com/docs/multichannel)
