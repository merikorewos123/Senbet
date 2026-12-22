const SAFE_AVATAR_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/;
const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_DATA_URL_CHARS = 65536;

export function isSafeAvatarDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_DATA_URL_CHARS &&
    SAFE_AVATAR_RE.test(value)
  );
}

/**
 * Compresses an uploaded profile image client-side into a small square WebP/JPEG data URL
 * (max 160x160 px, typically 3–10 KB) so avatars load instantaneously with near-zero network weight.
 */
export async function compressProfileImage(file: File, size = 160): Promise<string> {
  if (!file || !file.type.startsWith('image/')) {
    throw new Error('እባክዎ ትክክለኛ የምስል ፋይል (JPG, PNG, WebP) ይምረጡ።');
  }
  if (file.type === 'image/svg+xml') {
    throw new Error('SVG ምስሎች ለደህንነት ሲባል አይፈቀዱም። እባክዎ JPG፣ PNG ወይም WebP ይጠቀሙ።');
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new Error('የምስሉ መጠን ከ10 MB መብለጥ የለበትም።');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('ምስሉን ማንበብ አልተቻለም። እባክዎ ሌላ ምስል ይሞክሩ።'));
      el.src = objectUrl;
    });

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) {
      throw new Error('የምስሉ መጠን ትክክል አይደለም።');
    }

    const crop = Math.min(srcW, srcH);
    const sx = Math.floor((srcW - crop) / 2);
    const sy = Math.floor((srcH - crop) / 2);

    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('የምስል ማቀናበሪያ (Canvas) በብራውዘሩ ላይ አልተገኘም።');
    }
    ctx.drawImage(img, sx, sy, crop, crop, 0, 0, size, size);

    const tryEncode = (mime: 'image/webp' | 'image/jpeg', q: number): string => {
      try {
        return canvas.toDataURL(mime, q);
      } catch {
        return '';
      }
    };

    const qualities = [0.76, 0.62, 0.48, 0.34];
    for (const q of qualities) {
      const webp = tryEncode('image/webp', q);
      if (webp.startsWith('data:image/webp;base64,') && webp.length <= MAX_DATA_URL_CHARS) {
        return webp;
      }
      const jpeg = tryEncode('image/jpeg', q);
      if (jpeg.startsWith('data:image/jpeg;base64,') && jpeg.length <= MAX_DATA_URL_CHARS) {
        return jpeg;
      }
    }

    throw new Error('ምስሉን መጭመቅ አልተቻለም። እባክዎ አነስ ያለ ምስል ይምረጡ።');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
