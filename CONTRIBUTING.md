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

```sh
npm run lint
npm test              # the checks themselves
npm run build
npm run test:api      # the built site, with stand-ins for the AI models
npm run test:browser  # the same in Chrome
```

The browser test uses the Chrome on your computer. Set `CHROMIUM_PATH` if it is somewhere else.

If you changed a detection check, run `npm run benchmark` on some real and some AI-made images, and give the before and after scores in the pull request.

Keep each pull request to one change, and say in plain words what it does and how you tested it. Never commit real keys, tokens or personal data, including in test files.
