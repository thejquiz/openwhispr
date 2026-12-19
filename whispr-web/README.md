# Whispr web app

A phone-friendly web app for dictation and meeting notes. Add it to the iPhone home screen and it opens like an app.

- **Dictate**: tap the mic, talk, tap again. The cleaned-up text is copied, ready to paste into Mail, Messages, Outlook or Procore.
- **Meeting**: record a meeting (or upload a Voice Memos recording) and get a transcript plus a summary with decisions and action items.
- **History**: every dictation and meeting, searchable, per person.
- **Profiles**: each person has their own API key, words list, language and history. On separate phones, each person just sets up their own.

No account and no subscription. It calls the speech service directly with your own pay-as-you-go key:

| Service | Speech model | Summary model | Rough cost |
| --- | --- | --- | --- |
| Groq (default) | `whisper-large-v3-turbo` | `openai/gpt-oss-120b` | about $0.04 per hour of audio, plus pennies for summaries |
| OpenAI | `gpt-4o-mini-transcribe` | `gpt-5-mini` | about $0.18 per hour of audio |

Models can be changed in Settings → Advanced if a service renames them. "Test key" checks that the key works and that both models exist.

## Where things are stored

Everything stays on the phone: settings and keys in `localStorage`, history and meeting audio in IndexedDB. Audio goes straight from the phone to Groq or OpenAI. Meeting audio is deleted once it's transcribed, unless "Keep meeting audio" is on or a part failed (so it can be retried).

## iPhone notes

- Install: open the site in Safari → Share → **Add to Home Screen**.
- Keep the screen on and Whispr in front while recording a meeting. iOS pauses web apps when the phone locks or you switch apps. The app asks iOS to keep the screen awake, saves audio every 10 seconds, and recovers a cut-off recording from History. For a meeting where the phone must lock, record in Voice Memos and use **Upload a recording**.
- Uploads over 24 MB are decoded on the phone and sent in 5-minute parts. Very long files (over about 2 hours) may be too much for the phone's memory.
- A web app can't add a system keyboard. Dictate here, then paste.

## Hosting

`.github/workflows/whispr-web-pages.yml` publishes this folder to GitHub Pages on every push to `main` that touches it. One-time setup: repository **Settings → Pages → Source: GitHub Actions**. The app is then at `https://thejquiz.github.io/openwhispr/`.

It's plain HTML, CSS and JavaScript with no build step, so any static host works too. Run it locally with `npx serve whispr-web` (the microphone needs `localhost` or HTTPS).

## iPhone Shortcut

There's no server here, so a Shortcut can call the same service directly: **Record Audio** → **Get Contents of URL** `POST https://api.groq.com/openai/v1/audio/transcriptions` with header `Authorization: Bearer <key>` and form fields `file` (the recording), `model` = `whisper-large-v3-turbo`, `prompt` = your words list → **Get Dictionary Value** `text` → **Copy to Clipboard**.

After changing files, bump `VERSION` in `sw.js` so installed copies pick up the update.
