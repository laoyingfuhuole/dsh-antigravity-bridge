import { readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";

const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024;

const EXT_TO_MEDIA_TYPE = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const SUPPORTED_MEDIA_TYPES = new Set(Object.values(EXT_TO_MEDIA_TYPE));

export function detectImageMediaType(buffer, fallbackName = "") {
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return "image/png";
    }
    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return "image/jpeg";
    }
    // GIF: GIF87a or GIF89a
    if (
      buffer[0] === 0x47 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x38 &&
      (buffer[4] === 0x37 || buffer[4] === 0x39) &&
      buffer[5] === 0x61
    ) {
      return "image/gif";
    }
    // WebP: RIFF....WEBP
    if (
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
  }

  const ext = extname(fallbackName || "").toLowerCase();
  return EXT_TO_MEDIA_TYPE[ext] ?? null;
}

/**
 * Normalizes caller-supplied image descriptors into DSH's wire-encoded image part:
 * `{ type: "image", data: "<canonical-base64>", mediaType, name? }`.
 *
 * Accepts either:
 * - string file path (e.g. "/path/to/screenshot.png")
 * - `{ path, name?, mediaType? }`
 * - `{ data, mediaType?, name? }` (base64 string, optionally a data URL)
 */
export async function resolveImageParts(images = []) {
  if (!Array.isArray(images) || images.length === 0) return [];

  const parts = [];
  for (let i = 0; i < images.length; i++) {
    const raw = images[i];
    const item = typeof raw === "string" ? { path: raw } : raw;
    if (!item || typeof item !== "object") {
      throw new Error(`images[${i}] must be a file path string or an image descriptor object`);
    }

    if (typeof item.path === "string" && item.path.trim().length > 0) {
      const absPath = resolve(item.path.trim());
      const fileStat = await stat(absPath);
      if (!fileStat.isFile()) {
        throw new Error(`images[${i}]: "${absPath}" is not a regular file`);
      }
      if (fileStat.size === 0) {
        throw new Error(`images[${i}]: "${absPath}" is empty`);
      }
      if (fileStat.size > MAX_IMAGE_FILE_BYTES) {
        throw new Error(
          `images[${i}]: "${absPath}" exceeds ${Math.round(MAX_IMAGE_FILE_BYTES / 1024 / 1024)} MiB limit`
        );
      }

      const buf = await readFile(absPath);
      const name =
        typeof item.name === "string" && item.name.trim().length > 0
          ? item.name.trim()
          : basename(absPath);
      const mediaType = item.mediaType ?? detectImageMediaType(buf, name);
      if (!mediaType || !SUPPORTED_MEDIA_TYPES.has(mediaType)) {
        throw new Error(
          `images[${i}]: unsupported or unrecognized image format for "${name}" (supported: png, jpeg, webp, gif)`
        );
      }

      parts.push({
        type: "image",
        data: buf.toString("base64"),
        mediaType,
        name,
      });
      continue;
    }

    if (typeof item.data === "string" && item.data.trim().length > 0) {
      let base64Input = item.data.trim();
      let mediaType = typeof item.mediaType === "string" ? item.mediaType.trim() : null;

      const dataUrlMatch = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(base64Input);
      if (dataUrlMatch) {
        mediaType = mediaType ?? dataUrlMatch[1].toLowerCase();
        base64Input = dataUrlMatch[2];
      }

      const buf = Buffer.from(base64Input, "base64");
      if (buf.length === 0) {
        throw new Error(`images[${i}]: decoded image bytes are empty`);
      }
      if (buf.length > MAX_IMAGE_FILE_BYTES) {
        throw new Error(
          `images[${i}]: decoded image exceeds ${Math.round(MAX_IMAGE_FILE_BYTES / 1024 / 1024)} MiB limit`
        );
      }

      const name = typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : undefined;
      mediaType = mediaType ?? detectImageMediaType(buf, name ?? "");
      if (!mediaType || !SUPPORTED_MEDIA_TYPES.has(mediaType)) {
        throw new Error(
          `images[${i}]: unsupported or unrecognized image mediaType "${mediaType ?? ""}" (supported: png, jpeg, webp, gif)`
        );
      }

      parts.push({
        type: "image",
        data: buf.toString("base64"),
        mediaType,
        ...(name ? { name } : {}),
      });
      continue;
    }

    throw new Error(`images[${i}] must provide either "path" or base64 "data"`);
  }

  return parts;
}
