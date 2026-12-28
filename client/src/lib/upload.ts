import { formatBytes } from './format.js';

export const ALLOWED_VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.mov', '.webm'] as const;

export const ACCEPT_VIDEO_EXTENSIONS = '.mp4,.mkv,.mov,.webm,.MP4,.MKV,.MOV,.WEBM';

export type UploadValidationResult =
  | { valid: true }
  | { valid: false; error: string };

export function getLowercaseExtension(filename: string): string {
  if (/[\u0000-\u001F\u007F]/.test(filename)) return '';
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const dotIndex = base.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === base.length - 1) return '';
  const stem = base.slice(0, dotIndex);
  if (/^\.+$/.test(stem)) return '';
  return base.slice(dotIndex).toLowerCase();
}

export function validateUploadFile(
  file: { name: string; size: number },
  maxUploadSizeBytes?: number
): UploadValidationResult {
  if (!Number.isFinite(file.size)) {
    return { valid: false, error: 'Selected file has an invalid size.' };
  }
  if (file.size <= 0) {
    return { valid: false, error: 'Selected file is empty.' };
  }

  const ext = getLowercaseExtension(file.name);
  if (!ALLOWED_VIDEO_EXTENSIONS.includes(ext as (typeof ALLOWED_VIDEO_EXTENSIONS)[number])) {
    return {
      valid: false,
      error: 'Unsupported file format. Allowed formats: MP4, MKV, MOV, WebM.',
    };
  }

  if (
    maxUploadSizeBytes !== undefined &&
    Number.isFinite(maxUploadSizeBytes) &&
    maxUploadSizeBytes > 0 &&
    file.size > maxUploadSizeBytes
  ) {
    return {
      valid: false,
      error: `File exceeds the maximum upload size of ${formatBytes(maxUploadSizeBytes)}.`,
    };
  }

  return { valid: true };
}
