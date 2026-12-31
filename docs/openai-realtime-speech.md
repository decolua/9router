# OpenAI Realtime speech

POST /v1/audio/speech with a configured direct OpenAI key.

```json
{"model":"openai/gpt-realtime-2.1-mini","voice":"marin","input":"Hello!","response_format":"wav"}
```

The optional model suffix /marin selects a voice too. Realtime returns 24 kHz mono PCM. The router waits for a completed response before returning PCM, WAV, MP3 (default), or JSON with base64 MP3. The audio buffer is limited to 16 MiB and the session to two minutes. Explicit legacy Speech API models still use HTTP. A generative model may vary the wording. Disclose AI-generated speech to listeners.

[OpenAI migration guide](https://developers.openai.com/api/docs/guides/text-to-speech)
