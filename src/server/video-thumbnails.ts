import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import env from "../env.js";

export type ThumbnailStatus = "pending" | "processing" | "ready" | "error";

export type ThumbnailSheet = {
  fileName: string;
  startTimeSec: number;
  tileCount: number;
};

export type ThumbnailMeta = {
  version: 1;
  videoId: string;
  durationSec: number;
  intervalSec: number;
  width: number;
  height: number;
  columns: number;
  rows: number;
  tileCount: number;
  sheets: ThumbnailSheet[];
};

export type ThumbnailGenerator = {
  getStatus: (videoId: string) => ThumbnailStatus;
  getThumbnailDir: (videoId: string) => string;
  getMeta: (videoId: string) => Promise<ThumbnailMeta | null>;
  ensureThumbnails: (
    videoId: string,
    sourceFilePath?: string,
  ) => Promise<ThumbnailMeta | null>;
  buildVtt: (meta: ThumbnailMeta) => string;
};

const SHEET_COLUMNS = 10;
const SHEET_ROWS = 10;
const TILES_PER_SHEET = SHEET_COLUMNS * SHEET_ROWS;
const THUMBNAIL_QUALITY = "5";

const clampInt = (value: number, min: number, fallback: number): number => {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.floor(value));
};

const INTERVAL_SEC = clampInt(env.THUMBNAIL_INTERVAL_SEC, 1, 10);
const THUMBNAIL_WIDTH = clampInt(env.THUMBNAIL_WIDTH, 16, 160);
const THUMBNAIL_HEIGHT = clampInt(env.THUMBNAIL_HEIGHT, 16, 90);

const formatVttTimestamp = (totalSeconds: number): string => {
  const totalMs = Math.max(0, Math.round(totalSeconds * 1000));
  const milliseconds = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const seconds = totalSec % 60;
  const totalMinutes = Math.floor(totalSec / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);

  return [
    String(hours).padStart(2, "0"),
    String(minutes).padStart(2, "0"),
    `${String(seconds).padStart(2, "0")}.${String(milliseconds).padStart(3, "0")}`,
  ].join(":");
};

const isReadableFile = async (filePath: string): Promise<boolean> => {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
};

const probeDurationSec = (inputPath: string): Promise<number | null> =>
  new Promise((resolve) => {
    const probe = spawn("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=nw=1:nk=1",
      inputPath,
    ]);

    let output = "";
    probe.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    probe.on("close", (code) => {
      if (code !== 0) {
        resolve(null);
        return;
      }
      const duration = Number.parseFloat(output.trim());
      resolve(Number.isFinite(duration) && duration > 0 ? duration : null);
    });
    probe.on("error", () => resolve(null));
  });

const readPlaylistDurationSec = async (
  playlistPath: string,
): Promise<number | null> => {
  try {
    const content = await fsp.readFile(playlistPath, "utf8");
    let total = 0;
    for (const match of content.matchAll(/#EXTINF:([0-9.]+)/g)) {
      const value = Number.parseFloat(match[1]);
      if (Number.isFinite(value) && value > 0) {
        total += value;
      }
    }
    return total > 0 ? total : null;
  } catch {
    return null;
  }
};

type ProcessResult = { ok: boolean; error?: string };

const runFfmpegThumbnails = (
  inputPath: string,
  outputPattern: string,
): Promise<ProcessResult> =>
  new Promise((resolve) => {
    const videoFilter = [
      `fps=1/${INTERVAL_SEC}`,
      `scale=${THUMBNAIL_WIDTH}:${THUMBNAIL_HEIGHT}:force_original_aspect_ratio=decrease`,
      `pad=${THUMBNAIL_WIDTH}:${THUMBNAIL_HEIGHT}:(ow-iw)/2:(oh-ih)/2`,
      `tile=${SHEET_COLUMNS}x${SHEET_ROWS}`,
    ].join(",");

    const ffmpeg = spawn("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      inputPath,
      "-map",
      "0:v:0",
      "-an",
      "-sn",
      "-vf",
      videoFilter,
      "-q:v",
      THUMBNAIL_QUALITY,
      "-start_number",
      "0",
      "-f",
      "image2",
      outputPattern,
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
          error: `ffmpeg exited with code ${code}: ${stderr.slice(-800)}`,
        });
      }
    });
    ffmpeg.on("error", (err) => {
      resolve({ ok: false, error: `ffmpeg spawn error: ${err.message}` });
    });
  });

export const createThumbnailGenerator = (
  dataDir: string,
): ThumbnailGenerator => {
  const hlsBaseDir = path.join(dataDir, "hls");
  const states = new Map<string, ThumbnailStatus>();
  const inFlightByVideoId = new Map<string, Promise<ThumbnailMeta | null>>();
  const pendingJobs: Array<() => void> = [];
  let hasActiveJob = false;

  const getThumbnailDir = (videoId: string): string =>
    path.join(hlsBaseDir, videoId, "thumbs");

  const getMetaPath = (videoId: string): string =>
    path.join(getThumbnailDir(videoId), "meta.json");

  const readMetaFromDisk = async (
    videoId: string,
  ): Promise<ThumbnailMeta | null> => {
    try {
      const raw = await fsp.readFile(getMetaPath(videoId), "utf8");
      const parsed = JSON.parse(raw) as ThumbnailMeta;
      if (
        parsed?.version !== 1 ||
        typeof parsed.durationSec !== "number" ||
        typeof parsed.intervalSec !== "number" ||
        typeof parsed.width !== "number" ||
        typeof parsed.height !== "number" ||
        typeof parsed.columns !== "number" ||
        typeof parsed.rows !== "number" ||
        typeof parsed.tileCount !== "number" ||
        !Array.isArray(parsed.sheets)
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  };

  const getStatus = (videoId: string): ThumbnailStatus => {
    const state = states.get(videoId);
    if (state === "processing") {
      return "processing";
    }
    if (fs.existsSync(getMetaPath(videoId))) {
      return "ready";
    }
    return state ?? "pending";
  };

  const getMeta = async (videoId: string): Promise<ThumbnailMeta | null> => {
    const meta = await readMetaFromDisk(videoId);
    if (meta && states.get(videoId) !== "processing") {
      states.set(videoId, "ready");
    }
    return meta;
  };

  const runExclusive = <T>(task: () => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const run = async (): Promise<void> => {
        hasActiveJob = true;
        try {
          resolve(await task());
        } catch (error) {
          reject(error);
        } finally {
          hasActiveJob = false;
          const next = pendingJobs.shift();
          if (next) {
            next();
          }
        }
      };

      if (hasActiveJob) {
        pendingJobs.push(() => {
          void run();
        });
        return;
      }

      void run();
    });

  const resolveInputPath = async (
    videoId: string,
    sourceFilePath?: string,
  ): Promise<string | null> => {
    if (sourceFilePath && (await isReadableFile(sourceFilePath))) {
      return sourceFilePath;
    }

    const playlistPath = path.join(hlsBaseDir, videoId, "playlist.m3u8");
    if (await isReadableFile(playlistPath)) {
      return playlistPath;
    }

    return null;
  };

  const resolveDurationSec = async (
    videoId: string,
    inputPath: string,
  ): Promise<number | null> => {
    const playlistPath = path.join(hlsBaseDir, videoId, "playlist.m3u8");

    if (inputPath.toLowerCase().endsWith(".m3u8")) {
      const fromPlaylist = await readPlaylistDurationSec(playlistPath);
      if (fromPlaylist) {
        return fromPlaylist;
      }
    }

    const probed = await probeDurationSec(inputPath);
    if (probed) {
      return probed;
    }

    return readPlaylistDurationSec(playlistPath);
  };

  const generate = async (
    videoId: string,
    inputPath: string,
  ): Promise<ThumbnailMeta | null> => {
    const thumbnailDir = getThumbnailDir(videoId);

    try {
      const durationSec = await resolveDurationSec(videoId, inputPath);
      if (!durationSec) {
        throw new Error("could not determine video duration");
      }

      await fsp.rm(thumbnailDir, { recursive: true, force: true });
      await fsp.mkdir(thumbnailDir, { recursive: true });

      const outputPattern = path.join(thumbnailDir, "sprite_%03d.jpg");
      const result = await runFfmpegThumbnails(inputPath, outputPattern);
      if (!result.ok) {
        throw new Error(result.error ?? "ffmpeg thumbnail generation failed");
      }

      const generatedFiles = (await fsp.readdir(thumbnailDir))
        .filter((fileName) => /^sprite_\d{3}\.jpg$/.test(fileName))
        .sort();

      if (generatedFiles.length === 0) {
        throw new Error("ffmpeg produced no thumbnail sprites");
      }

      const expectedTileCount = Math.max(
        1,
        Math.ceil(durationSec / INTERVAL_SEC),
      );
      const sheetCount = Math.min(
        generatedFiles.length,
        Math.ceil(expectedTileCount / TILES_PER_SHEET),
      );
      const tileCount = Math.min(
        expectedTileCount,
        sheetCount * TILES_PER_SHEET,
      );

      const sheets: ThumbnailSheet[] = generatedFiles
        .slice(0, sheetCount)
        .map((fileName, index) => ({
          fileName,
          startTimeSec: index * TILES_PER_SHEET * INTERVAL_SEC,
          tileCount: Math.min(
            TILES_PER_SHEET,
            tileCount - index * TILES_PER_SHEET,
          ),
        }));

      const meta: ThumbnailMeta = {
        version: 1,
        videoId,
        durationSec,
        intervalSec: INTERVAL_SEC,
        width: THUMBNAIL_WIDTH,
        height: THUMBNAIL_HEIGHT,
        columns: SHEET_COLUMNS,
        rows: SHEET_ROWS,
        tileCount,
        sheets,
      };

      await fsp.writeFile(
        getMetaPath(videoId),
        `${JSON.stringify(meta, null, 2)}\n`,
        "utf8",
      );

      states.set(videoId, "ready");
      console.log(
        `[thumbnails] generated ${tileCount} thumbnail(s) for ${videoId}`,
      );
      return meta;
    } catch (error) {
      states.set(videoId, "error");
      console.error(
        `[thumbnails] generation failed for ${videoId}:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  };

  const ensureThumbnails = (
    videoId: string,
    sourceFilePath?: string,
  ): Promise<ThumbnailMeta | null> => {
    const existing = inFlightByVideoId.get(videoId);
    if (existing) {
      return existing;
    }

    const job = (async (): Promise<ThumbnailMeta | null> => {
      const cached = await readMetaFromDisk(videoId);
      if (cached) {
        states.set(videoId, "ready");
        return cached;
      }

      states.set(videoId, "processing");
      const inputPath = await resolveInputPath(videoId, sourceFilePath);
      if (!inputPath) {
        states.set(videoId, "error");
        console.error(`[thumbnails] no input found for ${videoId}`);
        return null;
      }

      return runExclusive(() => generate(videoId, inputPath));
    })().finally(() => {
      inFlightByVideoId.delete(videoId);
    });

    inFlightByVideoId.set(videoId, job);
    return job;
  };

  const buildVtt = (meta: ThumbnailMeta): string => {
    const lines = ["WEBVTT", ""];

    for (let index = 0; index < meta.tileCount; index += 1) {
      const startTimeSec = index * meta.intervalSec;
      if (startTimeSec >= meta.durationSec) {
        break;
      }

      const endTimeSec = Math.min(
        meta.durationSec,
        startTimeSec + meta.intervalSec,
      );
      const sheetIndex = Math.floor(index / TILES_PER_SHEET);
      const sheet = meta.sheets[sheetIndex];
      if (!sheet) {
        break;
      }

      const tileIndex = index % TILES_PER_SHEET;
      const x = (tileIndex % meta.columns) * meta.width;
      const y = Math.floor(tileIndex / meta.columns) * meta.height;

      lines.push(
        `${formatVttTimestamp(startTimeSec)} --> ${formatVttTimestamp(endTimeSec)}`,
      );
      lines.push(
        `thumbnails/${sheet.fileName}#xywh=${x},${y},${meta.width},${meta.height}`,
      );
      lines.push("");
    }

    return lines.join("\n");
  };

  return {
    getStatus,
    getThumbnailDir,
    getMeta,
    ensureThumbnails,
    buildVtt,
  };
};
