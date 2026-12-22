# Contributing to IsItAI

Bug reports and small pull requests are welcome. For a larger change, open an issue first so we can agree on it.

## Set up

```sh
git clone https://github.com/Ali2191/isitai.git
cd isitai/isitai
npm install
cp .env.example .env.local
npm run dev
```

## Before you open a pull request

Run `npm run lint` and `npm run build`. If you changed a detection check, run `scripts/benchmark.mjs` on some real and some AI-made images, and give the before and after scores in the pull request.

Keep each pull request to one change, and say in plain words what it does and how you tested it. Never commit real keys, tokens or personal data, including in test files.
