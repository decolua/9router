// Editable API key metadata (name + free-text note). The API rejects input
// beyond these bounds (400) instead of truncating it silently.
export const API_KEY_NAME_MAX_LENGTH = 100;
export const API_KEY_NOTE_MAX_LENGTH = 500;
