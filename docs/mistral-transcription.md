# Mistral file transcription

Configure a Mistral API key in Providers, then upload an audio file to 9Router's existing `/v1/audio/transcriptions` endpoint. Use `mistral/voxtral-mini-transcribe-3-0` or `mistral/voxtral-small-transcribe-3-0`. For a restricted gateway key, add the selected model to the key's allow list.

```bash
curl http://localhost:20128/v1/audio/transcriptions \
  -H "Authorization: Bearer $NINEROUTER_API_KEY" \
  -F model=mistral/voxtral-mini-transcribe-3-0 \
  -F file=@meeting.wav \
  -F timestamp_granularities=segment \
  -F diarize=true
```

The default JSON response includes Mistral's transcript, language, usage, and any requested segments. `response_format=text` returns plain text. `response_format=verbose_json` requests segment timestamps and includes numeric segment IDs. When `context_bias` is absent, `prompt` supplies context for Mistral. Use `language` to pin the language and set `diarize=true` for a speaker label on each segment. This integration accepts multipart audio files and returns a completed transcript. [Mistral file transcription guide](https://docs.mistral.ai/studio/audio/speech-to-text/transcribe-files)
