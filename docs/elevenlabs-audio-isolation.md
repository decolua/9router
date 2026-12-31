# ElevenLabs audio isolation

POST multipart audio to /v1/audio-isolation or /v1/audio-isolation/stream. Use a 9Router API key with access to elevenlabs/audio-isolation and an ElevenLabs connection. Set file_format to other (default) for encoded audio or pcm_s16le_16 for raw mono little-endian 16-bit PCM at 16 kHz.

Uploads are parsed before forwarding. The response is binary audio and can be consumed as it arrives.

[ElevenLabs reference](https://elevenlabs.io/docs/api-reference/audio-isolation/stream)
