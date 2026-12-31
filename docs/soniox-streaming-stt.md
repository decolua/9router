# Soniox speech recognition

Add a Soniox connection. In the standalone server, open /v1/soniox/transcribe-websocket with Authorization Bearer followed by an active 9Router API key. The server uses a direct Soniox connection. Send this first text frame, followed by binary audio and an empty frame to finish.

```json
{"model":"stt-rt-v6","audio_format":"auto","language_hints":["fa"],"enable_speaker_diarization":true,"translation":{"type":"one_way","target_language":"en"}}
```

The router passes through interim and final token events including speaker and translation fields. Clients can send keepalive and finalize controls. Do not send provider credentials in the frame. The first frame must arrive within 10 seconds. Keep audio frames below 2 MiB.

For files up to 16 MiB, use POST /v1/audio/transcriptions with model=soniox/stt-rt-v6, file and optional language. This returns finalized text.

[Soniox WebSocket reference](https://docs.soniox.com/api-reference/stt/websocket-api)
