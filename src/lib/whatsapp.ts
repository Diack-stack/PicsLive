/**
 * PicsLive - Service d'envoi automatique de la galerie sur WhatsApp
 * Supporte Meta WhatsApp Cloud API (officiel) et Twilio WhatsApp API.
 */

export interface WhatsAppSendResult {
  sent: boolean;
  provider: "meta" | "twilio" | "none";
  error?: string;
}

export async function sendGalleryWhatsApp(params: {
  toE164: string;
  guestName: string;
  eventName: string;
  galleryUrl: string;
  photoCount: number;
}): Promise<WhatsAppSendResult> {
  const { toE164, guestName, eventName, galleryUrl, photoCount } = params;

  const messageText =
    photoCount > 0
      ? `Bonjour ${guestName} 👋\n\nVos ${photoCount} photo(s) de l'événement *${eventName}* sont prêtes !\n\nAccédez à votre galerie privée ici :\n${galleryUrl}\n\n— CreatifPics Dakar`
      : `Bonjour ${guestName} 👋\n\nVotre profil est bien enregistré pour *${eventName}*.\n\nDès que nos photographes vous captureront, vos photos apparaîtront ici :\n${galleryUrl}\n\n— CreatifPics Dakar`;

  // 1. Meta WhatsApp Cloud API
  const metaToken = process.env.WHATSAPP_CLOUD_TOKEN;
  const metaPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (metaToken && metaPhoneId) {
    try {
      const cleanPhone = toE164.replace(/[^\d]/g, "");
      const res = await fetch(
        `https://graph.facebook.com/v20.0/${metaPhoneId}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${metaToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            to: cleanPhone,
            type: "text",
            text: { body: messageText },
          }),
        }
      );
      if (res.ok) {
        return { sent: true, provider: "meta" };
      }
      const errBody = await res.text();
      console.error("[WhatsApp Meta] Error:", errBody);
      return { sent: false, provider: "meta", error: errBody };
    } catch (e: any) {
      return { sent: false, provider: "meta", error: e?.message };
    }
  }

  // 2. Twilio WhatsApp API
  const twilioSid = process.env.TWILIO_ACCOUNT_SID;
  const twilioToken = process.env.TWILIO_AUTH_TOKEN;
  const twilioFrom = process.env.TWILIO_WHATSAPP_FROM; // ex: whatsapp:+14155238886
  if (twilioSid && twilioToken && twilioFrom) {
    try {
      const toFormatted = toE164.startsWith("whatsapp:") ? toE164 : `whatsapp:${toE164}`;
      const fromFormatted = twilioFrom.startsWith("whatsapp:")
        ? twilioFrom
        : `whatsapp:${twilioFrom}`;

      const form = new URLSearchParams({
        To: toFormatted,
        From: fromFormatted,
        Body: messageText,
      });

      const auth = Buffer.from(`${twilioSid}:${twilioToken}`).toString("base64");
      const res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${auth}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        }
      );
      if (res.ok) {
        return { sent: true, provider: "twilio" };
      }
      const errBody = await res.text();
      console.error("[WhatsApp Twilio] Error:", errBody);
      return { sent: false, provider: "twilio", error: errBody };
    } catch (e: any) {
      return { sent: false, provider: "twilio", error: e?.message };
    }
  }

  // 3. Aucun fournisseur configuré pour l'instant
  return { sent: false, provider: "none" };
}
