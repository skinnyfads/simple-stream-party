import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";

export type EmbeddedSubtitleStatus =
  | "pending"
  | "processing"
  | "ready"
  | "error";

export type EmbeddedSubtitleTrack = {
  fileName: string;
  streamIndex: number;
  codec: string;
  language?: string;
  title?: string;
  label: string;
};

export type EmbeddedSubtitleManifest = {
  version: 1;
  videoId: string;
  tracks: EmbeddedSubtitleTrack[];
};

export type EmbeddedSubtitleExtractor = {
  getStatus: (videoId: string) => EmbeddedSubtitleStatus;
  ensureExtracted: (
    videoId: string,
    sourceFilePath: string,
  ) => Promise<EmbeddedSubtitleManifest | null>;
};

// Text-based subtitle codecs that can be converted to WebVTT.
// Bitmap formats (PGS/VobSub/DVD) are skipped.
const TEXT_SUBTITLE_CODECS = new Set([
  "subrip",
  "srt",
  "ass",
  "ssa",
  "mov_text",
  "webvtt",
  "text",
]);

const getEmbeddedRoot = (dataDir: string): string =>
  path.join(dataDir, "subtitles", "embedded");

export const getEmbeddedDir = (dataDir: string, videoId: string): string =>
  path.join(getEmbeddedRoot(dataDir), videoId);

const getManifestPath = (dataDir: string, videoId: string): string =>
  path.join(getEmbeddedDir(dataDir, videoId), "manifest.json");

const statFile = async (
  filePath: string,
): Promise<Awaited<ReturnType<typeof fsp.stat>> | null> => {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
};

const isSafeVideoId = (videoId: string): boolean =>
  /^[A-Za-z0-9_-]+$/.test(videoId);

export const readEmbeddedSubtitleManifest = async (
  dataDir: string,
  videoId: string,
): Promise<EmbeddedSubtitleManifest | null> => {
  if (!isSafeVideoId(videoId)) {
    return null;
  }

  try {
    const raw = await fsp.readFile(getManifestPath(dataDir, videoId), "utf8");
    const parsed = JSON.parse(raw) as EmbeddedSubtitleManifest;
    if (
      parsed?.version !== 1 ||
      typeof parsed.videoId !== "string" ||
      !Array.isArray(parsed.tracks)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

type ProbedStream = {
  index: number;
  codec_name?: string;
  tags?: { language?: string; title?: string };
};

const probeSubtitleStreams = (
  sourceFilePath: string,
): Promise<ProbedStream[]> =>
  new Promise((resolve) => {
    const probe = spawn("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "s",
      "-show_entries",
      "stream=index,codec_name:stream_tags=language,title",
      "-of",
      "json",
      sourceFilePath,
    ]);

    let output = "";
    probe.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    probe.on("close", (code) => {
      if (code !== 0) {
        resolve([]);
        return;
      }
      try {
        const parsed = JSON.parse(output) as { streams?: ProbedStream[] };
        resolve(Array.isArray(parsed.streams) ? parsed.streams : []);
      } catch {
        resolve([]);
      }
    });
    probe.on("error", () => resolve([]));
  });

const runFfmpegExtract = (
  sourceFilePath: string,
  streamIndex: number,
  outputPath: string,
): Promise<{ ok: boolean; error?: string }> =>
  new Promise((resolve) => {
    const ffmpeg = spawn("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      sourceFilePath,
      "-map",
      `0:${streamIndex}`,
      "-c:s",
      "webvtt",
      "-f",
      "webvtt",
      outputPath,
    ]);

    let stderr = "";
    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    ffmpeg.on("close", (code) => {
      if (code === 0) {
        resolve({ ok: true });
      } else {
        resolve({
          ok: false,
          error: `ffmpeg exited with code ${code}: ${stderr.slice(-500)}`,
        });
      }
    });
    ffmpeg.on("error", (err) => {
      resolve({ ok: false, error: `ffmpeg spawn error: ${err.message}` });
    });
  });

const toSafeSegment = (value: string | undefined, fallback: string): string => {
  const cleaned = (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 24) || fallback;
};

const normalizeOptional = (value: string | undefined): string | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
};

const buildLabel = (
  title: string | undefined,
  language: string | undefined,
  ordinal: number,
): string => title ?? language ?? `Track ${ordinal}`;

const manifestIsComplete = async (
  dataDir: string,
  manifest: EmbeddedSubtitleManifest,
): Promise<boolean> => {
  const dir = getEmbeddedDir(dataDir, manifest.videoId);
  for (const track of manifest.tracks) {
    const stat = await statFile(path.join(dir, track.fileName));
    if (!stat || stat.size === 0) {
      return false;
    }
  }
  return true;
};

export const createEmbeddedSubtitleExtractor = (
  dataDir: string,
): EmbeddedSubtitleExtractor => {
  const states = new Map<string, EmbeddedSubtitleStatus>();
  const inFlightByVideoId = new Map<
    string,
    Promise<EmbeddedSubtitleManifest | null>
  >();

  const getStatus = (videoId: string): EmbeddedSubtitleStatus =>
    states.get(videoId) ?? "pending";

  const extract = async (
    videoId: string,
    sourceFilePath: string,
  ): Promise<EmbeddedSubtitleManifest | null> => {
    if (!isSafeVideoId(videoId)) {
      states.set(videoId, "error");
      return null;
    }

    const sourceStat = await statFile(sourceFilePath);
    if (!sourceStat) {
      states.set(videoId, "error");
      console.error(`[subtitles] source not found for ${videoId}`);
      return null;
    }

    const streams = await probeSubtitleStreams(sourceFilePath);
    const textStreams = streams.filter((stream) =>
      TEXT_SUBTITLE_CODECS.has((stream.codec_name ?? "").toLowerCase()),
    );

    const embeddedDir = getEmbeddedDir(dataDir, videoId);
    await fsp.mkdir(embeddedDir, { recursive: true });

    const tracks: EmbeddedSubtitleTrack[] = [];
    const usedFileNames = new Set<string>();
    let ordinal = 0;

    for (const stream of textStreams) {
      ordinal += 1;
      const language = normalizeOptional(stream.tags?.language);
      const title = normalizeOptional(stream.tags?.title);
      const codec = (stream.codec_name ?? "unknown").toLowerCase();

      const baseName = `${stream.index}-${toSafeSegment(language, "und")}`;
      let fileName = `${baseName}.vtt`;
      let suffix = 1;
      while (usedFileNames.has(fileName)) {
        fileName = `${baseName}-${suffix}.vtt`;
        suffix += 1;
      }
      usedFileNames.add(fileName);

      const outputPath = path.join(embeddedDir, fileName);
      const existing = await statFile(outputPath);

      if (!existing || existing.size === 0) {
        const result = await runFfmpegExtract(
          sourceFilePath,
          stream.index,
          outputPath,
        );
        if (!result.ok) {
          console.error(
            `[subtitles] failed to extract stream ${stream.index} for ${videoId}:`,
            result.error,
          );
          await fsp.rm(outputPath, { force: true });
          continue;
        }
      }

      const written = await statFile(outputPath);
      if (!written || written.size === 0) {
        continue;
      }

      tracks.push({
        fileName,
        streamIndex: stream.index,
        codec,
        ...(language ? { language } : {}),
        ...(title ? { title } : {}),
        label: buildLabel(title, language, ordinal),
      });
    }

    const manifest: EmbeddedSubtitleManifest = {
      version: 1,
      videoId,
      tracks,
    };

    await fsp.writeFile(
      getManifestPath(dataDir, videoId),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );

    if (tracks.length > 0) {
      console.log(
        `[subtitles] extracted ${tracks.length} embedded track(s) for ${videoId}`,
      );
    }

    return manifest;
  };

  const ensureExtracted = (
    videoId: string,
    sourceFilePath: string,
  ): Promise<EmbeddedSubtitleManifest | null> => {
    const existing = inFlightByVideoId.get(videoId);
    if (existing) {
      return existing;
    }

    const job = (async (): Promise<EmbeddedSubtitleManifest | null> => {
      const cached = await readEmbeddedSubtitleManifest(dataDir, videoId);
      if (cached && (await manifestIsComplete(dataDir, cached))) {
        states.set(videoId, "ready");
        return cached;
      }

      states.set(videoId, "processing");
      try {
        const manifest = await extract(videoId, sourceFilePath);
        states.set(videoId, manifest ? "ready" : "error");
        return manifest;
      } catch (error) {
        states.set(videoId, "error");
        console.error(
          `[subtitles] extraction failed for ${videoId}:`,
          error instanceof Error ? error.message : String(error),
        );
        return null;
      }
    })().finally(() => {
      inFlightByVideoId.delete(videoId);
    });

    inFlightByVideoId.set(videoId, job);
    return job;
  };

  return {
    getStatus,
    ensureExtracted,
  };
};
