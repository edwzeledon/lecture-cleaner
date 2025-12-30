This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## MVP: Local WhisperX + LLM workflow

This repository includes a minimal local WhisperX + LLM MVP integrated into the main UI.

Requirements (local):
- Python 3.8+
- `whisperx` CLI or `whisper` Python package
- Optionally an LLM environment (OpenAI key) — the scripts fall back to a heuristic extractor if none available.

# Quick run (after installing Python deps):

```bash
# Start dev server
npm run dev

# Open http://localhost:3000
```

Python scripts are in `scripts/`:
- `whisperx_infer.py` — runs WhisperX or whisper to produce a JSON transcript
- `llm_extract.py` — runs an LLM extractor (or heuristic fallback)

Set `PYTHON` env var to the python executable if needed.
