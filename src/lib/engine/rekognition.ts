import {
  RekognitionClient,
  CreateCollectionCommand,
  DeleteCollectionCommand,
  IndexFacesCommand,
  SearchFacesByImageCommand,
} from "@aws-sdk/client-rekognition";
import fs from "fs";
import path from "path";
import { FaceEngine, DetectedFace, SearchResult, FaceMatch } from "./types";

/**
 * Resolve an image input (base64 data URL, remote http(s) URL, or local /uploads/... path)
 * into a raw Uint8Array buffer for AWS Rekognition.
 */
async function resolveImageBytes(input: string): Promise<Uint8Array> {
  if (!input) {
    throw new Error("Image vide fournie à AWS Rekognition");
  }

  // 1. Data URI base64 (ex: data:image/jpeg;base64,...)
  if (input.startsWith("data:")) {
    const base64Part = input.includes(",") ? input.split(",")[1] : input;
    return Buffer.from(base64Part, "base64");
  }

  // 2. URL distante (ex: Supabase Storage https://...)
  if (input.startsWith("http://") || input.startsWith("https://")) {
    const response = await fetch(input);
    if (!response.ok) {
      throw new Error(`Impossible de télécharger l'image (${response.status}): ${input}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    return new Uint8Array(arrayBuffer);
  }

  // 3. Chemin local relatif (ex: /uploads/photo_xxx.jpg)
  if (input.startsWith("/")) {
    const localPath = path.join(process.cwd(), "public", input.replace(/^\/+/, ""));
    if (fs.existsSync(localPath)) {
      return fs.readFileSync(localPath);
    }
    // Si exécuté sur Vercel sans le fichier local, tenter via l'URL publique
    const appUrl = process.env.NEXT_PUBLIC_APP_URL;
    if (appUrl) {
      const response = await fetch(`${appUrl.replace(/\/$/, "")}${input}`);
      if (response.ok) {
        return new Uint8Array(await response.arrayBuffer());
      }
    }
    throw new Error(`Fichier image introuvable: ${localPath}`);
  }

  // 4. Base64 brut sans préfixe
  return Buffer.from(input, "base64");
}

/**
 * Production AWS Rekognition Engine adapter
 * Activated when FACE_ENGINE_MODE=AWS_REKOGNITION and AWS keys are configured
 */
export class RekognitionFaceEngine implements FaceEngine {
  readonly name = "AWS Rekognition";
  private client: RekognitionClient;
  private ensuredCollections = new Set<string>();

  constructor() {
    const region = process.env.AWS_REGION || "eu-west-1";
    this.client = new RekognitionClient({
      region,
      credentials:
        process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
          ? {
              accessKeyId: process.env.AWS_ACCESS_KEY_ID,
              secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
            }
          : undefined,
    });
  }

  private async ensureCollection(collectionId: string): Promise<void> {
    if (this.ensuredCollections.has(collectionId)) return;

    try {
      await this.client.send(new CreateCollectionCommand({ CollectionId: collectionId }));
    } catch (err: any) {
      if (err?.name !== "ResourceAlreadyExistsException") {
        throw err;
      }
    }
    this.ensuredCollections.add(collectionId);
  }

  async indexPhoto(
    collectionId: string,
    photoId: string,
    imageBufferOrUrl: string
  ): Promise<DetectedFace[]> {
    await this.ensureCollection(collectionId);
    const bytes = await resolveImageBytes(imageBufferOrUrl);

    const safeExternalId = photoId.replace(/[^a-zA-Z0-9_.\-:]/g, "_").slice(0, 255);

    const result = await this.client.send(
      new IndexFacesCommand({
        CollectionId: collectionId,
        ExternalImageId: safeExternalId,
        Image: { Bytes: bytes },
        DetectionAttributes: ["DEFAULT"],
        QualityFilter: "AUTO",
      })
    );

    const records = result.FaceRecords || [];
    return records.map((rec) => {
      const box = rec.Face?.BoundingBox;
      return {
        faceId: rec.Face?.FaceId || `aws_face_${photoId}`,
        confidence: Number((rec.Face?.Confidence ?? 99).toFixed(2)),
        boundingBox: {
          top: box?.Top ?? 0,
          left: box?.Left ?? 0,
          width: box?.Width ?? 0,
          height: box?.Height ?? 0,
        },
      };
    });
  }

  async searchFacesBySelfie(
    collectionId: string,
    selfieBase64OrUrl: string,
    thresholds: { sure?: number; sur?: number; probable: number } = { sure: 92, probable: 82 },
    _guestHint?: string
  ): Promise<SearchResult> {
    const startTime = Date.now();
    await this.ensureCollection(collectionId);

    const sureVal = thresholds.sure ?? thresholds.sur ?? 92;
    const probVal = Math.min(thresholds.probable ?? 82, 75);

    if (!selfieBase64OrUrl) {
      return {
        matches: [],
        matchedCount: 0,
        engineName: this.name,
        durationMs: Date.now() - startTime,
      };
    }

    const bytes = await resolveImageBytes(selfieBase64OrUrl);

    try {
      const result = await this.client.send(
        new SearchFacesByImageCommand({
          CollectionId: collectionId,
          Image: { Bytes: bytes },
          FaceMatchThreshold: probVal,
          MaxMatches: 100,
          QualityFilter: "NONE",
        })
      );

      // Déduplication par photoId en conservant la plus haute similarité
      const bestByPhoto = new Map<string, FaceMatch>();
      for (const match of result.FaceMatches || []) {
        const photoId = match.Face?.ExternalImageId;
        const faceId = match.Face?.FaceId;
        const similarity = Number((match.Similarity ?? 0).toFixed(1));
        if (!photoId || !faceId) continue;

        const zone: "sure" | "probable" = similarity >= sureVal ? "sure" : "probable";
        const existing = bestByPhoto.get(photoId);
        if (!existing || similarity > existing.similarity) {
          bestByPhoto.set(photoId, {
            photoId,
            faceId,
            similarity,
            zone,
          });
        }
      }

      const matches = Array.from(bestByPhoto.values()).sort(
        (a, b) => b.similarity - a.similarity
      );

      return {
        matches,
        matchedCount: matches.length,
        engineName: this.name,
        durationMs: Date.now() - startTime,
      };
    } catch (err: any) {
      // Si aucun visage détecté dans le selfie, renvoyer 0 match proprement
      if (err?.name === "InvalidParameterException") {
        return {
          matches: [],
          matchedCount: 0,
          engineName: this.name,
          durationMs: Date.now() - startTime,
        };
      }
      throw err;
    }
  }

  async deleteCollection(collectionId: string): Promise<boolean> {
    try {
      await this.client.send(new DeleteCollectionCommand({ CollectionId: collectionId }));
      this.ensuredCollections.delete(collectionId);
      return true;
    } catch (err: any) {
      if (err?.name === "ResourceNotFoundException") {
        return true;
      }
      throw err;
    }
  }
}
