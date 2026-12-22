import io

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

import main


@pytest.fixture
def worker(monkeypatch):
    """The worker with stand-ins for the models."""
    answers = {
        "haywoodsloan/ai-image-detector-deploy": [
            {"label": "real", "score": 0.2},
            {"label": "artificial", "score": 0.8},
        ],
        "Ateeqq/ai-vs-human-image-detector": [{"label": "ai", "score": 0.6}, {"label": "hum", "score": 0.4}],
        "umm-maybe/AI-image-detector": [{"label": "human", "score": 0.9}, {"label": "artificial", "score": 0.1}],
        "fakespot-ai/roberta-base-ai-text-detection-v1": [
            [{"label": "AI", "score": 0.97}, {"label": "Human", "score": 0.03}]
        ],
        "mo-thecreator/Deepfake-audio-detection": [{"label": "real", "score": 0.75}, {"label": "fake", "score": 0.25}],
    }
    asked = []

    def load(task, name):
        if name not in answers:
            raise OSError("not found")

        def model(content, **options):
            asked.append((task, name, content, options))
            return answers[name]

        return model

    monkeypatch.setattr(main, "load", load)
    client = TestClient(main.app)
    client.asked = asked
    return client


def picture() -> bytes:
    file = io.BytesIO()
    Image.new("RGBA", (40, 30), "red").save(file, "PNG")
    return file.getvalue()


def test_images(worker):
    answer = worker.post("/classify", content=picture()).json()
    assert answer["aiScore"] == 50.0
    assert answer["perModel"]["umm-maybe/AI-image-detector"] == 10.0
    assert worker.asked[0][2].mode == "RGB"


def test_one_missing_model_does_not_stop_the_others(worker, monkeypatch):
    monkeypatch.setenv("WORKER_MODELS", "nobody/nothing, Ateeqq/ai-vs-human-image-detector")
    answer = worker.post("/classify", content=picture()).json()
    assert (answer["aiScore"], list(answer["errors"])) == (60.0, ["nobody/nothing"])
    monkeypatch.setenv("WORKER_MODELS", "nobody/nothing")
    assert worker.post("/classify", content=picture()).status_code == 503


def test_text(worker):
    assert worker.post("/text-classify", json={"text": "hello " * 50}).json()["aiScore"] == 97.0
    assert worker.asked[0][3]["truncation"] is True
    assert worker.post("/text-classify", json={"text": " "}).status_code == 400


def test_audio(worker):
    samples = np.sin(np.arange(16000) / 20).astype("<f4")
    assert worker.post("/audio-classify", content=samples.tobytes()).json()["aiScore"] == 25.0
    heard = worker.asked[0][2]
    assert (heard["sampling_rate"], len(heard["raw"])) == (16000, 16000)
    assert worker.post("/audio-classify", content=b"123").status_code == 400


def test_token(worker, monkeypatch):
    monkeypatch.setenv("WORKER_TOKEN", "secret")
    assert worker.post("/classify", content=picture()).status_code == 401
    assert worker.post("/classify", content=picture(), headers={"Authorization": "Bearer secret"}).status_code == 200


def test_wrong_files(worker, monkeypatch):
    assert worker.post("/classify", content=b"not an image").status_code == 422
    monkeypatch.setattr(main, "MAX_BYTES", 10)
    assert worker.post("/classify", content=picture()).status_code == 413


def test_health(worker):
    assert len(worker.get("/health").json()["image"]) == 3


def test_labels():
    with pytest.raises(ValueError, match="painting"):
        main.ai_share([{"label": "painting", "score": 0.5}, {"label": "photo", "score": 0.5}])


def test_real_pipelines_take_these_arguments(tmp_path):
    """Tiny untrained models go through the real library, so a changed interface is noticed."""
    transformers = pytest.importorskip("transformers")
    config = transformers.ViTConfig(
        hidden_size=16, num_hidden_layers=1, num_attention_heads=2, intermediate_size=16, image_size=32, patch_size=16,
        id2label={0: "human", 1: "artificial"}, label2id={"human": 0, "artificial": 1},
    )  # fmt: skip
    transformers.ViTForImageClassification(config).save_pretrained(tmp_path / "image")
    transformers.ViTImageProcessor(size={"height": 32, "width": 32}).save_pretrained(tmp_path / "image")
    score = main.ask("image-classification", [str(tmp_path / "image")], Image.new("RGB", (50, 40)))["aiScore"]
    assert 0 < score < 100

    config = transformers.Wav2Vec2Config(
        hidden_size=16, num_hidden_layers=1, num_attention_heads=2, intermediate_size=16, conv_dim=(8, 8),
        conv_stride=(5, 4), conv_kernel=(10, 8), num_feat_extract_layers=2,
        num_conv_pos_embeddings=16, num_conv_pos_embedding_groups=2,
        id2label={0: "fake", 1: "real"}, label2id={"fake": 0, "real": 1},
    )  # fmt: skip
    transformers.Wav2Vec2ForSequenceClassification(config).save_pretrained(tmp_path / "audio")
    transformers.Wav2Vec2FeatureExtractor().save_pretrained(tmp_path / "audio")
    sound = {"raw": np.zeros(8000, dtype="<f4"), "sampling_rate": 16000}
    assert 0 < main.ask("audio-classification", [str(tmp_path / "audio")], sound)["aiScore"] < 100
