"""
PicsLive - Worker Python (Ingestion, Redimensionnement, Signature, Stockage & Indexation IA)
Surveille data/sftp_inbox, optimise chaque cliché, l'envoie vers Supabase et l'indexe dans AWS Rekognition.
"""

import os
import sys
import time
import random
import string
from datetime import datetime, timezone
from pathlib import Path
import requests
import boto3
from PIL import Image, ImageDraw, ImageFont, ImageEnhance, ImageOps

# Dossiers surveillés
BASE_DIR = Path(__file__).resolve().parent.parent.parent
WATCH_DIR = BASE_DIR / "data" / "sftp_inbox"
PROCESSED_DIR = BASE_DIR / "data" / "processed_photos"

WATCH_DIR.mkdir(parents=True, exist_ok=True)
PROCESSED_DIR.mkdir(parents=True, exist_ok=True)


def load_env_files() -> None:
    """Charge automatiquement .env et .env.local dans os.environ."""
    for env_name in [".env", ".env.local"]:
        env_path = BASE_DIR / env_name
        if not env_path.exists():
            continue
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and val:
                os.environ[key] = val


load_env_files()

SUPABASE_URL = os.environ.get("NEXT_PUBLIC_SUPABASE_URL", "").rstrip("/")
SUPABASE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "") or os.environ.get(
    "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", ""
)
AWS_REGION = os.environ.get("AWS_REGION", "eu-west-1")
AWS_ACCESS_KEY = os.environ.get("AWS_ACCESS_KEY_ID", "")
AWS_SECRET_KEY = os.environ.get("AWS_SECRET_ACCESS_KEY", "")
DEFAULT_EVENT_ID = "evt_dakar_gala_2026"
DEFAULT_COLLECTION = "picslive_gala_2026"
PHOTOGRAPHER_NAME = os.environ.get("PICSLIVE_PHOTOGRAPHER", "Canon R6 Mark II (SFTP)")


def get_rekognition_client():
    if not AWS_ACCESS_KEY or not AWS_SECRET_KEY:
        return None
    return boto3.client(
        "rekognition",
        region_name=AWS_REGION,
        aws_access_key_id=AWS_ACCESS_KEY,
        aws_secret_access_key=AWS_SECRET_KEY,
    )


def apply_picslive_watermark(image: Image.Image, text: str = "PicsLive · CreatifPics") -> Image.Image:
    """Applique une signature discrète dans le coin inférieur droit."""
    img_copy = image.convert("RGBA")
    txt_layer = Image.new("RGBA", img_copy.size, (255, 255, 255, 0))
    draw = ImageDraw.Draw(txt_layer)

    width, height = img_copy.size
    margin = int(width * 0.03)
    font_size = max(16, int(width * 0.022))

    try:
        font = ImageFont.truetype("arial.ttf", font_size)
    except IOError:
        font = ImageFont.load_default()

    bbox = draw.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    x = width - tw - margin
    y = height - th - margin

    draw.rectangle([x - 10, y - 6, x + tw + 10, y + th + 6], fill=(11, 25, 44, 160))
    draw.text((x, y), text, font=font, fill=(192, 138, 62, 230))

    combined = Image.alpha_composite(img_copy, txt_layer)
    return combined.convert("RGB")


def process_image(file_path: Path) -> dict:
    """Redimensionne en JPEG optimisé et appose la signature PicsLive."""
    print(f"[Worker] 1/4 Optimisation : {file_path.name}")
    try:
        with Image.open(file_path) as img:
            try:
                img = ImageOps.exif_transpose(img)
            except Exception:
                pass

            max_size = 2048
            if img.width > max_size or img.height > max_size:
                img.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)

            enhancer = ImageEnhance.Color(img)
            img = enhancer.enhance(1.05)

            final_img = apply_picslive_watermark(img)

            ts = int(time.time() * 1000)
            rand = "".join(random.choices(string.ascii_lowercase + string.digits, k=4))
            out_filename = f"photo_{ts}_{rand}.jpg"
            out_path = PROCESSED_DIR / out_filename
            final_img.save(out_path, "JPEG", quality=88, optimize=True)

            return {
                "success": True,
                "photo_id": f"photo_{ts}_{rand}",
                "filename": out_filename,
                "path": out_path,
                "bytes": out_path.read_bytes(),
                "width": final_img.width,
                "height": final_img.height,
            }
    except Exception as e:
        print(f"[Worker] Erreur traitement {file_path.name}: {e}")
        return {"success": False, "error": str(e)}


def upload_to_supabase_storage(filename: str, image_bytes: bytes) -> str | None:
    """Envoie l'image optimisée dans le bucket Supabase 'photos'."""
    if not SUPABASE_URL or not SUPABASE_KEY:
        return None
    url = f"{SUPABASE_URL}/storage/v1/object/photos/{filename}"
    headers = {
        "Authorization": f"Bearer {SUPABASE_KEY}",
        "apikey": SUPABASE_KEY,
        "Content-Type": "image/jpeg",
        "x-upsert": "true",
    }
    resp = requests.post(url, headers=headers, data=image_bytes, timeout=30)
    if resp.status_code in (200, 201):
        return f"{SUPABASE_URL}/storage/v1/object/public/photos/{filename}"
    print(f"[Worker] Erreur Supabase Storage ({resp.status_code}): {resp.text}")
    return None


def index_in_rekognition(photo_id: str, image_bytes: bytes, collection_id: str = DEFAULT_COLLECTION) -> int:
    """Indexe les visages de la photo dans AWS Rekognition."""
    rek = get_rekognition_client()
    if not rek:
        print("[Worker] AWS non configuré — indexation IA ignorée.")
        return 0
    try:
        try:
            rek.create_collection(CollectionId=collection_id)
        except rek.exceptions.ResourceAlreadyExistsException:
            pass

        resp = rek.index_faces(
            CollectionId=collection_id,
            ExternalImageId=photo_id,
            Image={"Bytes": image_bytes},
            DetectionAttributes=["DEFAULT"],
            QualityFilter="AUTO",
        )
        return len(resp.get("FaceRecords", []))
    except Exception as e:
        print(f"[Worker] Erreur AWS Rekognition: {e}")
        return 0


def save_photo_record(photo_id: str, public_url: str, faces_count: int) -> bool:
    """Enregistre la photo dans la table Supabase 'photos'."""
    if not SUPABASE_URL or not SUPABASE_KEY:
        return False
    url = f"{SUPABASE_URL}/rest/v1/photos"
    headers = {
        "Authorization": f"Bearer {SUPABASE_KEY}",
        "apikey": SUPABASE_KEY,
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
    }
    payload = {
        "id": photo_id,
        "evenement_id": DEFAULT_EVENT_ID,
        "photographe_nom": PHOTOGRAPHER_NAME,
        "prise_le": datetime.now(timezone.utc).isoformat(),
        "url": public_url,
        "statut": "indexée" if faces_count > 0 else "traitée",
        "visages_detectes": faces_count,
        "metadata": {"source": "worker_sftp"},
    }
    resp = requests.post(url, headers=headers, json=payload, timeout=15)
    if resp.status_code in (200, 201):
        return True
    print(f"[Worker] Erreur insertion Supabase ({resp.status_code}): {resp.text}")
    return False


def publish_photo(file_path: Path) -> bool:
    """Pipeline complet pour un fichier détecté dans sftp_inbox."""
    res = process_image(file_path)
    if not res.get("success"):
        return False

    photo_id = res["photo_id"]
    filename = res["filename"]
    image_bytes = res["bytes"]

    print(f"[Worker] 2/4 Upload Supabase Storage : {filename}")
    public_url = upload_to_supabase_storage(filename, image_bytes)
    if not public_url:
        return False

    print(f"[Worker] 3/4 Indexation IA AWS Rekognition : {photo_id}")
    faces_count = index_in_rekognition(photo_id, image_bytes)

    print(f"[Worker] 4/4 Enregistrement base Supabase ({faces_count} visage(s))")
    ok = save_photo_record(photo_id, public_url, faces_count)
    if ok:
        print(f"[Worker] ✅ Photo publiée en direct : {public_url}\n")
        file_path.unlink(missing_ok=True)
    return ok


def process_existing_once():
    """Traite les photos déjà présentes dans sftp_inbox puis s'arrête."""
    files = [
        p for p in WATCH_DIR.glob("*.*")
        if p.suffix.lower() in [".jpg", ".jpeg", ".png"]
    ]
    print(f"[*] {len(files)} photo(s) trouvée(s) dans {WATCH_DIR}")
    for item in files:
        publish_photo(item)


def watch_inbox():
    """Surveille le dossier SFTP en continu pour ingestion en direct."""
    print("[*] PicsLive Worker démarré (Supabase + AWS Rekognition).")
    print(f"[*] Dossier surveillé : {WATCH_DIR}")
    print(f"[*] Région AWS : {AWS_REGION} | Collection : {DEFAULT_COLLECTION}")
    print("[*] Déposez vos photos dans ce dossier ou connectez votre boîtier photo. Ctrl+C pour stopper.\n")

    while True:
        try:
            for item in WATCH_DIR.glob("*.*"):
                if item.suffix.lower() in [".jpg", ".jpeg", ".png"]:
                    # Laisser le temps au transfert du boîtier de se terminer
                    time.sleep(0.5)
                    publish_photo(item)
            time.sleep(1.0)
        except KeyboardInterrupt:
            print("\n[Worker] Arrêt.")
            break
        except Exception as e:
            print(f"[Worker Error] {e}")
            time.sleep(2.0)


if __name__ == "__main__":
    if "--watch" in sys.argv:
        watch_inbox()
    elif "--once" in sys.argv:
        process_existing_once()
    else:
        print("Worker prêt. Options :")
        print("  python services/worker/worker.py --watch   (surveillance continue)")
        print("  python services/worker/worker.py --once    (traiter le dossier maintenant)")
