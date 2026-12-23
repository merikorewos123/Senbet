const SAFE_AVATAR_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/;
const MAX_INPUT_BYTES = 15 * 1024 * 1024;
const MAX_DATA_URL_CHARS = 21 * 1024 * 1024;

export function isSafeAvatarDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_DATA_URL_CHARS &&
    SAFE_AVATAR_RE.test(value)
  );
}

/**
 * Reads the uploaded profile image directly at full original (ultra) quality
 * without any resizing, cropping, or lossy compression.
 */
export async function compressProfileImage(file: File, _size?: number): Promise<string> {
  if (!file || !file.type.startsWith('image/')) {
    throw new Error('እባክዎ ትክክለኛ የምስል ፋይል (JPG, PNG, WebP) ይምረጡ።');
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error('የሚፈቀዱ የምስል አይነቶች JPG፣ PNG እና WebP ብቻ ናቸው።');
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new Error('የምስሉ መጠን ከ15 MB መብለጥ የለበትም።');
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('ምስሉን ማንበብ አልተቻለም። እባክዎ ሌላ ምስል ይሞክሩ።'));
      }
    };
    reader.onerror = () => reject(new Error('ምስሉን ማንበብ አልተቻለም። እባክዎ ሌላ ምስል ይሞክሩ።'));
    reader.readAsDataURL(file);
  });

  if (!isSafeAvatarDataUrl(dataUrl)) {
    throw new Error('የምስሉ ቅርጸት ወይም መጠን ትክክል አይደለም።');
  }

  return dataUrl;
}
