# OpenAI file transcription

Send multipart POST /v1/audio/transcriptions with model=openai/gpt-transcribe and file. Optional prompt, language and response_format are forwarded. Repeat keywords[] and languages[] for domain terms and multilingual recordings. For example, send languages[]=fa and languages[]=en. Set stream=true for server-sent events. Other transcription models retain their existing handlers.

[OpenAI file transcription](https://developers.openai.com/api/docs/guides/speech-to-text)
