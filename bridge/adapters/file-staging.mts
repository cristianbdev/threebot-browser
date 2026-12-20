// Secure file staging for mybrowser_upload (HP side): validates realpath containment
// inside allowed bot roots, blocks secret/system filenames, enforces strict byte caps,
// detects MIME types, and computes verifiable SHA-256 hashes before transfer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

export const MAX_UPLOAD_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB total per upload (stays under 6 MiB WSS frame cap after base64)
export const MAX_UPLOAD_FILES_PER_CALL = 5;

export interface StagedFileRef {
  realPath: string;
  name: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  buffer: Buffer;
}

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const DENIED_BASENAME_RE = /^(?:\.env(?:\..+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|id_ecdsa(?:\.pub)?|authorized_keys|known_hosts|t3-token|credentials\.json|vault\.db|vault\.key|devices\.json|bots\.json)$/i;
const DENIED_EXT_RE = /\.(?:pem|key|p12|pfx|jks|kdbx)$/i;
const DENIED_SEGMENT_RE = /^(?:\.ssh|\.gnupg|\.aws|\.config|\.bot)$/i;

export function detectMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function formatBytesHuman(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function defaultUploadRootsForBot(botSlug: string, dataDir?: string): string[] {
  // ARGUS-28: reject traversal/dot slugs strictly and scope default uploads to the bot's
  // library + recordings folders (never the entire bot home with memory/ or .bot/).
  if (typeof botSlug !== "string" || !/^[a-zA-Z0-9._-]+$/.test(botSlug) || botSlug === "." || botSlug === ".." || botSlug.includes("..")) {
    return [];
  }
  const roots: string[] = [];
  const botsBase = process.env.THREEBOT_BOTS_DIR || path.join(os.homedir(), "threebot", "home", "bots");
  roots.push(path.join(botsBase, botSlug, "library"));
  if (dataDir) roots.push(path.join(dataDir, "recordings", botSlug));
  if (process.env.TB_UPLOAD_ALLOWED_ROOTS) {
    for (const part of process.env.TB_UPLOAD_ALLOWED_ROOTS.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) roots.push(trimmed);
    }
  }
  return roots;
}

export class UploadStageError extends Error {
  code: "invalid_arguments" | "operation_not_allowed" | "payload_too_large";
  constructor(code: "invalid_arguments" | "operation_not_allowed" | "payload_too_large", message: string) {
    super(message);
    this.name = "UploadStageError";
    this.code = code;
  }
}

export function stageUploadFiles(
  rawPaths: readonly string[],
  allowedRoots: readonly string[],
  opts: { maxTotalBytes?: number } = {},
): StagedFileRef[] {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new UploadStageError("invalid_arguments", "Se requiere al menos una ruta de archivo para subir.");
  }
  if (rawPaths.length > MAX_UPLOAD_FILES_PER_CALL) {
    throw new UploadStageError("invalid_arguments", `Máximo ${MAX_UPLOAD_FILES_PER_CALL} archivos por subida.`);
  }
  const resolvedRoots: string[] = [];
  for (const r of allowedRoots) {
    try {
      resolvedRoots.push(fs.realpathSync(r));
    } catch { /* root may not exist yet */ }
  }
  if (resolvedRoots.length === 0) {
    throw new UploadStageError("operation_not_allowed", "No hay directorios permitidos disponibles para subir archivos desde este Bot.");
  }

  const maxTotalBytes = opts.maxTotalBytes ?? MAX_UPLOAD_FILE_BYTES;
  let totalBytes = 0;
  const staged: StagedFileRef[] = [];

  for (const raw of rawPaths) {
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
      throw new UploadStageError("invalid_arguments", "Ruta de archivo inválida.");
    }
    if (!path.isAbsolute(raw)) {
      throw new UploadStageError("invalid_arguments", `La ruta debe ser absoluta: ${raw}`);
    }
    let realPath: string;
    try {
      realPath = fs.realpathSync(raw);
    } catch {
      throw new UploadStageError("invalid_arguments", `El archivo no existe o no es legible: ${path.basename(raw)}`);
    }
    const insideAllowed = resolvedRoots.some((root) => realPath === root || realPath.startsWith(`${root}${path.sep}`));
    if (!insideAllowed) {
      throw new UploadStageError("operation_not_allowed", "Archivo fuera de los directorios permitidos para este Bot (subida denegada).");
    }
    const segments = realPath.split(path.sep);
    const baseName = path.basename(realPath);
    if (DENIED_BASENAME_RE.test(baseName) || DENIED_EXT_RE.test(baseName) || segments.some((s) => DENIED_SEGMENT_RE.test(s))) {
      throw new UploadStageError("operation_not_allowed", `Archivo bloqueado por política de seguridad (${baseName}).`);
    }
    // ARGUS-29: open once with O_NOFOLLOW and fstat/read from the same fd to eliminate TOCTOU.
    let fd: number;
    try {
      const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
      fd = fs.openSync(realPath, flags);
    } catch {
      throw new UploadStageError("invalid_arguments", `No se pudo abrir el archivo: ${baseName}`);
    }
    let buffer: Buffer;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new UploadStageError("invalid_arguments", `La ruta no es un archivo regular: ${baseName}`);
      }
      if (stat.size <= 0) {
        throw new UploadStageError("invalid_arguments", `El archivo está vacío (0 bytes): ${baseName}`);
      }
      if (totalBytes + stat.size > maxTotalBytes) {
        throw new UploadStageError(
          "payload_too_large",
          `El tamaño total (${formatBytesHuman(totalBytes + stat.size)}) supera el tope permitido de ${formatBytesHuman(maxTotalBytes)}.`,
        );
      }
      buffer = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (buffer.byteLength <= 0) {
      throw new UploadStageError("invalid_arguments", `El archivo está vacío (0 bytes): ${baseName}`);
    }
    totalBytes += buffer.byteLength;
    if (totalBytes > maxTotalBytes) {
      throw new UploadStageError(
        "payload_too_large",
        `El tamaño total (${formatBytesHuman(totalBytes)}) supera el tope permitido de ${formatBytesHuman(maxTotalBytes)}.`,
      );
    }
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    staged.push({
      realPath,
      name: baseName,
      mimeType: detectMimeType(baseName),
      bytes: buffer.byteLength,
      sha256,
      buffer,
    });
  }
  return staged;
}
