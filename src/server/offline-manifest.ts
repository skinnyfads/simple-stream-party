import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

export type OfflineManifestSegment = {
  index: number;
  fileName: string;
  url: string;
  durationSec: number;
  startTimeSec: number;
  endTimeSec: number;
  sizeBytes: number;
};

export type OfflineManifestSubtitle = {
  id: string;
  fileName: string;
  format: string;
  sizeBytes: number;
  modifiedAtMs: number;
  url: string;
  label?: string;
  language?: string;
};

export type OfflineManifest = {
  videoId: string;
  title: string;
  version: string;
  playlistUrl: string;
  durationSec: number;
  totalBytes: number;
  segmentCount: number;
  segments: OfflineManifestSegment[];
  subtitles: OfflineManifestSubtitle[];
};

export type OfflineManifestErrorCode =
  | "hls_not_ready"
  | "invalid_hls_playlist";

export class OfflineManifestError extends Error {
  readonly code: OfflineManifestErrorCode;

  constructor(code: OfflineManifestErrorCode, message: string) {
    super(message);
    this.name = "OfflineManifestError";
    this.code = code;
  }
}

const roundSeconds = (value: number): number =>
  Math.round(value * 1000) / 1000;

export const buildOfflineManifest = async ({
  videoId,
  title,
  baseUrl,
  hlsDir,
  playlistPath,
  subtitles = [],
}: {
  videoId: string;
  title: string;
  baseUrl: string;
  hlsDir: string;
  playlistPath: string;
  subtitles?: OfflineManifestSubtitle[];
}): Promise<OfflineManifest> => {
  let playlistText: string;
  try {
    playlistText = await fsp.readFile(playlistPath, "utf8");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new OfflineManifestError(
        "hls_not_ready",
        "HLS playlist is not available",
      );
    }
    throw error;
  }

  const versionHash = crypto
    .createHash("sha256")
    .update(playlistText, "utf8");
  const segments: OfflineManifestSegment[] = [];
  const playlistLines = playlistText.split(/\r?\n/);
  let pendingDurationSec: number | null = null;
  let elapsedSec = 0;

  for (const rawLine of playlistLines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      const value = Number(line.slice("#EXTINF:".length).split(",")[0]);
      if (!Number.isFinite(value) || value <= 0) {
        throw new OfflineManifestError(
          "invalid_hls_playlist",
          "HLS playlist contains an invalid segment duration",
        );
      }
      pendingDurationSec = value;
      continue;
    }

    if (line.startsWith("#")) {
      continue;
    }

    if (pendingDurationSec === null) {
      throw new OfflineManifestError(
        "invalid_hls_playlist",
        "HLS playlist segment is missing EXTINF metadata",
      );
    }

    let fileName: string;
    try {
      fileName = decodeURIComponent(line);
    } catch {
      throw new OfflineManifestError(
        "invalid_hls_playlist",
        "HLS playlist contains an invalid segment name",
      );
    }

    if (
      fileName !== path.basename(fileName) ||
      path.extname(fileName).toLowerCase() !== ".ts"
    ) {
      throw new OfflineManifestError(
        "invalid_hls_playlist",
        "HLS playlist contains an unsupported segment path",
      );
    }

    const fullPath = path.join(hlsDir, fileName);
    const normalized = path.normalize(fullPath);
    if (!normalized.startsWith(hlsDir + path.sep)) {
      throw new OfflineManifestError(
        "invalid_hls_playlist",
        "HLS playlist segment path escapes the HLS directory",
      );
    }

    let stat;
    try {
      stat = await fsp.stat(fullPath);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        throw new OfflineManifestError(
          "hls_not_ready",
          "HLS segment is not available",
        );
      }
      throw error;
    }

    if (!stat.isFile()) {
      throw new OfflineManifestError(
        "hls_not_ready",
        "HLS segment is not a file",
      );
    }

    const durationSec = pendingDurationSec;
    const startTimeSec = elapsedSec;
    const endTimeSec = elapsedSec + durationSec;
    elapsedSec = endTimeSec;

    segments.push({
      index: segments.length,
      fileName,
      url: `${baseUrl}/videos/${encodeURIComponent(videoId)}/hls/${encodeURIComponent(fileName)}`,
      durationSec: roundSeconds(durationSec),
      startTimeSec: roundSeconds(startTimeSec),
      endTimeSec: roundSeconds(endTimeSec),
      sizeBytes: stat.size,
    });

    versionHash.update(
      `|${fileName}:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
      "utf8",
    );
    pendingDurationSec = null;
  }

  if (!segments.length) {
    throw new OfflineManifestError(
      "invalid_hls_playlist",
      "HLS playlist has no segments",
    );
  }

  const sortedSubtitles = [...subtitles].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  for (const subtitle of sortedSubtitles) {
    versionHash.update(
      `|subtitle:${subtitle.id}:${subtitle.fileName}:${subtitle.sizeBytes}:${Math.trunc(subtitle.modifiedAtMs)}`,
      "utf8",
    );
  }

  const totalBytes = segments.reduce(
    (sum, segment) => sum + segment.sizeBytes,
    0,
  );

  return {
    videoId,
    title,
    version: versionHash.digest("hex"),
    playlistUrl: `${baseUrl}/videos/${encodeURIComponent(videoId)}/hls/playlist.m3u8`,
    durationSec: roundSeconds(elapsedSec),
    totalBytes,
    segmentCount: segments.length,
    segments,
    subtitles: sortedSubtitles,
  };
};
