# IsItAI

Upload a picture and find out how likely it is that an AI made it, and why.

**Live:** [isitai-gilt.vercel.app](https://isitai-gilt.vercel.app)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Next.js 16](https://img.shields.io/badge/Next.js-16-black)

Most AI detectors give you one number. IsItAI combines several independent checks and shows what each one found, with a range instead of false precision. When the evidence conflicts it says "uncertain".

## What it checks

| Check | What it looks at |
|---|---|
| AI models | Image classifiers on Hugging Face, Replicate or fal.ai |
| Metadata | EXIF, XMP and IPTC data, and C2PA content credentials |
| Dimensions | Sizes that image generators commonly produce |
| File structure | How the JPEG was put together |
| Pixels | Frequency patterns, noise and blocks |
| Sensor noise | The faint pattern a real camera leaves (PRNU), and double compression |
| Generator fingerprints | Traces typical of known tools |
| Anatomy | Faces and bodies that do not add up |
| Movement | Consistency between frames of a GIF or video |

There are pages for [text, audio and video](https://isitai-gilt.vercel.app) as well, for comparing two images, for checking where a file came from, and for auditing a list of image URLs.

## Privacy

Uploaded images are not saved. Results are stored under the image's SHA-256 hash, and shared reports hold the findings without the image and expire after seven days. If you configure an outside model provider, the image is sent to it for scoring.

## Run it

The app is in the `isitai/` folder. You need Node 20.9 or newer.

```sh
git clone https://github.com/Ali2191/isitai.git
cd isitai/isitai
npm install
cp .env.example .env.local
npm run dev
```

Open http://localhost:3000. It works without any keys: the local checks run, and the result is marked as degraded because no AI model took part. Add `HUGGINGFACE_API_KEY` for a proper result. All settings are described in [`.env.example`](isitai/.env.example).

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
| `POST /api/detect` | Image file or URL, up to 10 MB |
| `POST /api/text` | `{"text": "..."}`, about 40 words or more |
| `POST /api/audio` | Audio file in the field `audio` |
| `POST /api/video` | Video file |
| `POST /api/bulk` | CSV of image URLs, or `{"urls": [...]}` |
| `POST /api/report` | Creates a link to a report |

Requests are limited per IP address.

## Accuracy

IsItAI is an estimate, not proof. Screenshots, heavy compression and re-uploads remove the clues it needs, and new generators can fool it. No accuracy figure has been published for it. Do not use a result alone to accuse someone.

To measure it on your own labelled images, run `node scripts/benchmark.mjs path/to/samples`, with `real/` and `ai/` folders inside.

## Project layout

```
isitai/
  app/          pages and API routes (Next.js)
  lib/          the detection code; analyze.js runs the image checks
  extension/    browser extension: right-click an image to check it
  worker/       optional Python service that hosts the models yourself
  scripts/      benchmark, calibration, API key check
```

More: [extension](isitai/extension/README.md) · [worker](isitai/worker/README.md) · [contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
