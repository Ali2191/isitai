# IsItAI

Upload a picture and find out how likely it is that an AI made it, and why.

**Live:** [isitai-gilt.vercel.app](https://isitai-gilt.vercel.app)

[![CI](https://github.com/Ali2191/isitai/actions/workflows/ci.yml/badge.svg)](https://github.com/Ali2191/isitai/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Next.js 16](https://img.shields.io/badge/Next.js-16-black)

Most AI detectors give you one number. IsItAI combines several independent checks and shows what each one found, with a range around the score. When the evidence does not settle it, it says "inconclusive".

## What it checks

| Check | What it looks at |
|---|---|
| AI models | Three image classifiers on Hugging Face, asked at the same time. You can add models from Replicate or fal.ai, or run your own |
| What the file says | Content Credentials (C2PA), the IPTC label for AI-made pictures, prompts saved by Stable Diffusion and ComfyUI, camera data and software names |
| Dimensions | Sizes that image generators commonly produce |
| File structure | How the JPEG was saved, and whether its tables are a camera's own |
| Pixels | How detail fades with frequency, unused brightness levels |
| Grain | The fine noise of a camera sensor, over the whole picture and per region |
| Repeating patterns | The regular grid that generators and AI upscalers can leave |
| Anatomy | Eyes, teeth and fingers |
| Change over time | Consistency between the frames of a GIF or video |

The AI models count most. If the file itself says that AI made it, that settles the result.

It also has pages for [text](https://isitai-gilt.vercel.app/isitext), [audio](https://isitai-gilt.vercel.app/isitaudio) and [video](https://isitai-gilt.vercel.app/isvideo), for [comparing two images](https://isitai-gilt.vercel.app/compare), for [checking where a file came from](https://isitai-gilt.vercel.app/provenance), and for [auditing a list of image links](https://isitai-gilt.vercel.app/bulk-audit).

## Privacy

Uploaded files are not kept. Results are stored under the file's SHA-256 hash for up to 90 days. A shared report is packed into its own link, holds the findings without the file, and stops working after seven days. When a model provider is set up, the image, three frames of a video or the text is sent to it for scoring. The local mode on the front page runs entirely in the browser.

## Run it

The app is in the `isitai/` folder. You need Node 20.9 or newer.

```sh
git clone https://github.com/Ali2191/isitai.git
cd isitai/isitai
npm install
cp .env.example .env.local
npm run dev
```

Open http://localhost:3000. The AI models can run in two places:

- **At Hugging Face:** put a [token](https://huggingface.co/settings/tokens) into `HUGGINGFACE_API_KEY`. Hugging Face asks for a verified card on the account and charges per use beyond a small monthly credit.
- **On your own machine, free of charge:** start the [worker](isitai/worker/README.md) and set `MODEL_WORKER_URL`.

`npm run check-models` tells you if they answer. Without it, IsItAI checks the file and its pixels. All settings are described in [`.env.example`](isitai/.env.example).

ffmpeg for audio and video comes with `npm install`.

## API

```sh
# a file
curl -F "image=@photo.jpg" https://isitai-gilt.vercel.app/api/detect

# a link
curl -X POST https://isitai-gilt.vercel.app/api/detect \
  -H "Content-Type: application/json" \
  -d '{"url": "https://example.com/photo.jpg"}'
```

| Endpoint | Input |
|---|---|
| `POST /api/detect` | Image file in the field `image`, or `{"url": "..."}`, up to 10 MB |
| `POST /api/text` | `{"text": "..."}`, 40 words or more |
| `POST /api/audio` | Audio file in the field `audio`, up to 25 MB |
| `POST /api/video` | Video or GIF in the field `video`, or `{"url": "..."}`, up to 25 MB |
| `POST /api/compare` | Images in the fields `original` and `suspected` |
| `POST /api/provenance` | Any image in the field `file` |
| `POST /api/bulk` | `{"urls": [...]}` or CSV, up to 50 links. `?format=csv` answers with a spreadsheet |
| `POST /api/report` | An image, a link or a result. Answers with a link to share |
| `GET /api/status` | Which models are active |

Requests are limited per IP address. The hosted site accepts uploads up to 4.5 MB; larger files work with a link or on your own server.

## Reading the result

The score is evidence, and the range around it shows how strong. Combine it with where the picture came from and what else you know, and never accuse someone because of a score alone.

To measure accuracy on your own labelled images, put them in folders called `real/` and `ai/` and run:

```sh
npm run benchmark path/to/samples
```

The numbers then show up at `/api/benchmark`. Answers to "Was this verdict right?" are used too: a weekly job adjusts the scores once there are enough of them.

## Project layout

```
isitai/
  app/          pages and API routes (Next.js)
  lib/          the detection code; analyze.js runs the image checks
  extension/    browser extension: right-click an image to check it
  worker/       optional Python service that runs the models on your own machine
  scripts/      benchmark, calibration, model check
  tests/        checks, API and browser tests
```

More: [extension](isitai/extension/README.md) · [worker](isitai/worker/README.md) · [contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
