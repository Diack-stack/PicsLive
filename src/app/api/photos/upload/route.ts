import { NextResponse } from "next/server";
import { supabaseDbService } from "@/lib/supabaseDb";
import { getFaceEngine } from "@/lib/engine";
import fs from "fs";
import path from "path";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { filename = "upload.jpg", data, photographeNom = "Canon R6 Mark II (SFTP)" } = body;

    if (!data) {
      return NextResponse.json({ success: false, error: "Données image requises" }, { status: 400 });
    }

    // Extraction base64
    let base64Data = data;
    let contentType = "image/jpeg";
    if (data.includes(",")) {
      const prefix = data.split(",")[0];
      const match = prefix.match(/data:(.*?);/);
      if (match) contentType = match[1];
      base64Data = data.split(",")[1];
    }

    const ext = path.extname(filename) || ".jpg";
    const safeName = `photo_${Date.now()}_${Math.floor(Math.random() * 900) + 100}${ext}`;
    const buffer = Buffer.from(base64Data, "base64");

    // 1. Tenter l'upload vers Supabase Storage (compatible Vercel & Cloud)
    let photoUrl = await supabaseDbService.uploadPhotoBuffer(safeName, buffer, contentType);

    // 2. Fallback local si Supabase Storage n'est pas disponible
    if (!photoUrl) {
      const uploadsDir = path.join(process.cwd(), "public", "uploads");
      if (!fs.existsSync(uploadsDir)) {
        fs.mkdirSync(uploadsDir, { recursive: true });
      }
      const filePath = path.join(uploadsDir, safeName);
      fs.writeFileSync(filePath, buffer);
      photoUrl = `/uploads/${safeName}`;
    }

    const event = await supabaseDbService.getEvent();
    const engine = getFaceEngine();

    const newPhoto = await supabaseDbService.addPhoto({
      evenementId: event.id,
      photographeNom,
      url: photoUrl,
      statut: "traitée",
      visagesDetectes: 0,
    });

    // Indexation faciale automatique (AWS Rekognition en prod, ou Simulateur)
    try {
      const faces = await engine.indexPhoto(event.collectionMoteur, newPhoto.id, data);
      newPhoto.visagesDetectes = faces.length;
      newPhoto.statut = "indexée";
      await supabaseDbService.updatePhotoIndexStatus(newPhoto.id, "indexée", faces.length);
    } catch (indexErr) {
      console.error("Face indexing error:", indexErr);
    }

    return NextResponse.json({ success: true, photo: newPhoto });
  } catch (error) {
    console.error("Upload error:", error);
    return NextResponse.json({ success: false, error: "Erreur lors de l'enregistrement" }, { status: 500 });
  }
}

