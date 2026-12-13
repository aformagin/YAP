'use strict';

const { execFile, spawn } = require('child_process');
const path = require('path');

// Containers that browsers can play directly via HTTP 206 byte-range streaming
const DIRECT_CONTAINERS = new Set(['mp4', 'm4v', 'webm']);

// Audio codecs natively supported in MP4/WebM by modern browsers
const BROWSER_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'vorbis']);

// Audio codecs that can be stream-copied directly into an MP4 container
const MP4_COPY_AUDIO_CODECS = new Set(['aac', 'mp3']);

// In-memory probe cache keyed by "<filePath>:<mtimeMs>"
const probeCache = new Map();
const MAX_CACHE_ENTRIES = 500;

/**
 * Probe a media file's primary video and audio codecs using ffprobe.
 * Returns { videoCodec, audioCodec } (lowercase strings or null).
 * Returns null if ffprobe fails or is unavailable.
 *
 * @param {string} filePath
 * @param {number} mtimeMs
 * @returns {Promise<{ videoCodec: string|null, audioCodec: string|null }|null>}
 */
function probeMedia(filePath, mtimeMs) {
  const cacheKey = `${filePath}:${mtimeMs}`;
  if (probeCache.has(cacheKey)) {
    return Promise.resolve(probeCache.get(cacheKey));
  }

  return new Promise((resolve) => {
    const args = [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name,codec_tag_string',
      '-of', 'json',
      filePath,
    ];

    execFile('ffprobe', args, { timeout: 10000 }, (err, stdout) => {
      if (err) {
        console.warn(`[FFmpeg] ffprobe failed for "${path.basename(filePath)}": ${err.message}`);
        return resolve(null);
      }

      try {
        const parsed = JSON.parse(stdout);
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const videoStream = streams.find((s) => s.codec_type === 'video');
        const audioStream = streams.find((s) => s.codec_type === 'audio');

        const result = {
          videoCodec: videoStream?.codec_name ? videoStream.codec_name.toLowerCase() : null,
          videoTag: videoStream?.codec_tag_string ? videoStream.codec_tag_string.toLowerCase() : null,
          audioCodec: audioStream?.codec_name ? audioStream.codec_name.toLowerCase() : null,
        };

        if (probeCache.size >= MAX_CACHE_ENTRIES) {
          const oldestKey = probeCache.keys().next().value;
          probeCache.delete(oldestKey);
        }
        probeCache.set(cacheKey, result);
        resolve(result);
      } catch (parseErr) {
        console.warn(`[FFmpeg] Failed to parse ffprobe output: ${parseErr.message}`);
        resolve(null);
      }
    });
  });
}

/**
 * Decide whether a video file can be direct-streamed or needs FFmpeg
 * remuxing / audio-only transcoding.
 *
 * Video is NEVER transcoded (-c:v copy) so low-power hosts like a
 * Raspberry Pi 3B stay well within CPU/RAM limits.
 *
 * @param {string} format - lowercase file extension without dot (e.g. 'mkv', 'mp4')
 * @param {{ videoCodec: string|null, audioCodec: string|null }|null} probe
 * @returns {{ mode: 'direct' | 'remux', transcodeAudio: boolean }}
 */
function decideStreamMode(format, probe) {
  const ext = (format || '').toLowerCase();
  const containerOk = DIRECT_CONTAINERS.has(ext);

  // If ffprobe was unavailable, remux non-native containers and direct-stream native ones
  if (!probe) {
    return containerOk
      ? { mode: 'direct', transcodeAudio: false, tagHevc: false }
      : { mode: 'remux', transcodeAudio: true, tagHevc: false };
  }

  const isHevc = probe.videoCodec === 'hevc';
  const needsHevcTagFix = isHevc && probe.videoTag !== 'hvc1';
  const audioCodec = probe.audioCodec;
  const audioOk = !audioCodec || BROWSER_AUDIO_CODECS.has(audioCodec);

  if (containerOk && audioOk && !needsHevcTagFix) {
    return { mode: 'direct', transcodeAudio: false, tagHevc: false };
  }

  // Needs remuxing (non-MP4 container, hev1 -> hvc1 tag fix) and/or audio transcoding
  const canCopyAudio = !audioCodec || MP4_COPY_AUDIO_CODECS.has(audioCodec);
  return {
    mode: 'remux',
    transcodeAudio: !canCopyAudio,
    tagHevc: isHevc,
  };
}

/**
 * Stream a video file through FFmpeg as fragmented MP4 (video copy, optional
 * hvc1 tag for HEVC, optional audio transcode to stereo AAC 192k) directly
 * to the Express response.
 *
 * Automatically kills the FFmpeg child process when the client disconnects.
 *
 * @param {string} filePath
 * @param {{ transcodeAudio: boolean, tagHevc?: boolean }} options
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function streamRemuxedVideo(filePath, { transcodeAudio, tagHevc = false }, req, res) {
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', filePath,
    // Map first video stream and optional first audio stream (skip subtitle/attachment
    // streams like PGS/SRT that would cause MP4 muxing to fail)
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-c:v', 'copy',
  ];

  if (tagHevc) {
    args.push('-tag:v', 'hvc1');
  }

  if (transcodeAudio) {
    args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
  } else {
    args.push('-c:a', 'copy');
  }

  args.push(
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
    'pipe:1'
  );

  const ffmpeg = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderrBuf = '';
  ffmpeg.stderr.on('data', (chunk) => {
    if (stderrBuf.length < 2048) {
      stderrBuf += chunk.toString();
    }
  });

  const killProcess = () => {
    if (!ffmpeg.killed) {
      ffmpeg.kill('SIGKILL');
    }
  };

  req.on('close', killProcess);
  res.on('close', killProcess);

  ffmpeg.on('error', (err) => {
    console.error(`[FFmpeg] Spawn error for "${path.basename(filePath)}": ${err.message}`);
    if (!res.headersSent) {
      res.status(500).json({ error: 'InternalError', message: 'FFmpeg failed to start' });
    } else {
      res.destroy();
    }
  });

  ffmpeg.on('close', (code, signal) => {
    if (code !== 0 && signal !== 'SIGKILL' && signal !== 'SIGTERM') {
      console.error(
        `[FFmpeg] Exited with code ${code} for "${path.basename(filePath)}": ${stderrBuf.trim()}`
      );
    }
  });

  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-cache',
  });

  ffmpeg.stdout.pipe(res);
}

module.exports = {
  probeMedia,
  decideStreamMode,
  streamRemuxedVideo,
};
