# Model worker

Runs the AI detection models on your own machine instead of Hugging Face. It has models for images, for text, and for audio, which the hosted service does not offer.

## Run it

You need Python 3.10 or newer and about 4 GB of memory.

```sh
cd isitai/worker
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
WORKER_TOKEN=choose-a-password python main.py
```

Then add this to the web app's `.env.local` and restart it:

```sh
MODEL_WORKER_URL=http://localhost:8000
MODEL_WORKER_TOKEN=choose-a-password
```

The models are downloaded the first time they are used, about 1.5 GB in all.

## Put it on a server

- **Docker:** `docker build -t isitai-worker . && docker run -p 8000:8000 -e WORKER_TOKEN=choose-a-password isitai-worker`
- **Modal:** follow the four lines at the top of `modal_deploy.py`.

## Settings

| Variable | Default |
|---|---|
| `WORKER_TOKEN` | none, everyone can use it |
| `WORKER_MODELS` | three image models, separated by commas |
| `WORKER_TEXT_MODEL` | `fakespot-ai/roberta-base-ai-text-detection-v1` |
| `WORKER_AUDIO_MODEL` | `mo-thecreator/Deepfake-audio-detection` |
| `WORKER_DEVICE` | `-1` for the processor, `0` for the first graphics card |
| `HOST`, `PORT` | `127.0.0.1`, `8000` |

Any classifier from Hugging Face works if one of its labels is called something like `ai`, `artificial`, `fake` or `generated`.

## Endpoints

| | Body | Answer |
|---|---|---|
| `POST /classify` | an image file | `{"aiScore": 0-100, "model": "...", "perModel": {...}}` |
| `POST /text-classify` | `{"text": "..."}` | the same |
| `POST /audio-classify` | 32-bit float samples, mono, 16 kHz | the same |
| `GET /health` | | the models in use |

## Tests

```sh
pip install -r requirements-dev.txt
pytest
```
