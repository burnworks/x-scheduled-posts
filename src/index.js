const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const { DateTime } = require('luxon');
const mime = require('mime-types');
const { TwitterApi } = require('twitter-api-v2');

const DEFAULT_TIMEZONE = 'Asia/Tokyo';
const DEFAULT_TWEETS_FILE = path.join(process.cwd(), 'data', 'tweets.yaml');
const LOG_FILE = path.join(process.cwd(), 'logs', 'tweet-log.jsonl');
const STATE_FILE = path.join(process.cwd(), 'state', 'post-history.json');

function parseArgs(argv) {
  const args = { file: null };
  for (let i = 0; i < argv.length; i += 1) {
    const current = argv[i];
    if (current === '--file' || current === '-f') {
      args.file = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function writeJsonAtomic(filePath, data) {
  ensureDir(filePath);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function appendJsonl(filePath, entry) {
  ensureDir(filePath);
  fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) {
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse state file: ${STATE_FILE}. ${error.message}`);
  }
}

function loadYaml(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`YAML file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  return YAML.parse(raw);
}

function parseSchedule(isoString, timezone) {
  if (!isoString || typeof isoString !== 'string') {
    return null;
  }
  const hasZone = /([zZ]|[+-]\d\d:\d\d)$/.test(isoString);
  const parsed = hasZone
    ? DateTime.fromISO(isoString, { setZone: true })
    : DateTime.fromISO(isoString, { zone: timezone });
  if (!parsed.isValid) {
    throw new Error(`Invalid schedule_at: ${isoString}`);
  }
  return parsed;
}

function normalizeImages(images, baseDir) {
  if (!images) {
    return [];
  }
  if (!Array.isArray(images)) {
    throw new Error('images must be an array');
  }

  return images.filter(Boolean).map((item, index) => {
    if (typeof item === 'string') {
      return { path: path.resolve(baseDir, item), alt: null };
    }
    if (item && typeof item === 'object') {
      const imagePath = item.path;
      if (!imagePath || typeof imagePath !== 'string') {
        throw new Error(`images[${index}].path must be a string`);
      }
      const alt = item.alt ?? null;
      if (alt !== null && alt !== undefined && typeof alt !== 'string') {
        throw new Error(`images[${index}].alt must be a string`);
      }
      return { path: path.resolve(baseDir, imagePath), alt };
    }
    throw new Error(`images[${index}] must be a string or object`);
  });
}

function resolveVideoPath(videoPath, baseDir) {
  if (!videoPath) {
    return null;
  }
  if (typeof videoPath !== 'string') {
    throw new Error('video must be a string path');
  }
  return path.resolve(baseDir, videoPath);
}

function flattenTweets(tweets, timezone, baseDir) {
  const flattened = [];
  const usedNumbers = new Set();

  function walk(node, parent) {
    if (!node || typeof node !== 'object') {
      throw new Error('Each tweet entry must be an object');
    }

    const rawNumber = node.number;
    if (rawNumber === undefined || rawNumber === null || rawNumber === '') {
      throw new Error('Tweet number is required');
    }
    const number = String(rawNumber).trim();
    if (!number) {
      throw new Error('Tweet number cannot be empty');
    }
    if (usedNumbers.has(number)) {
      throw new Error(`Duplicate tweet number: ${number}`);
    }
    usedNumbers.add(number);

    if (node.text !== undefined && typeof node.text !== 'string') {
      throw new Error(`Tweet ${number} text must be a string`);
    }
    const text = node.text ?? '';
    const images = normalizeImages(node.images, baseDir);
    const video = resolveVideoPath(node.video, baseDir);

    if (images.length > 4) {
      throw new Error(`Tweet ${number} has more than 4 images`);
    }
    if (video && images.length > 0) {
      throw new Error(`Tweet ${number} cannot include both images and video`);
    }
    if (!text && images.length === 0 && !video) {
      throw new Error(`Tweet ${number} needs text or media`);
    }

    const scheduleAtRaw = node.schedule_at ?? null;
    if (scheduleAtRaw !== null && scheduleAtRaw !== undefined && typeof scheduleAtRaw !== 'string') {
      throw new Error(`Tweet ${number} schedule_at must be a string`);
    }
    const scheduleAt = scheduleAtRaw
      ? parseSchedule(scheduleAtRaw, timezone)
      : parent?.scheduleAt ?? null;

    if (!scheduleAt) {
      throw new Error(`Tweet ${number} is missing schedule_at`);
    }

    if (parent?.scheduleAt && scheduleAt < parent.scheduleAt) {
      throw new Error(`Tweet ${number} schedule_at is earlier than its parent`);
    }

    if (node.thread !== undefined && !Array.isArray(node.thread)) {
      throw new Error(`Tweet ${number} thread must be an array`);
    }

    const item = {
      number,
      parentNumber: parent?.number ?? null,
      text,
      images,
      video,
      scheduleAt,
      scheduleAtRaw: scheduleAtRaw ?? parent?.scheduleAtRaw ?? null,
      thread: Array.isArray(node.thread) ? node.thread : [],
    };

    flattened.push(item);

    for (const child of item.thread) {
      walk(child, { number, scheduleAt, scheduleAtRaw: item.scheduleAtRaw });
    }
  }

  for (const tweet of tweets) {
    walk(tweet, null);
  }

  return flattened;
}

function buildLogEntry(runId, data) {
  return {
    timestamp: DateTime.utc().toISO(),
    run_id: runId,
    ...data,
  };
}

async function initTwitterClient(logFn) {
  const oauth1 =
    process.env.X_API_KEY &&
    process.env.X_API_KEY_SECRET &&
    process.env.X_ACCESS_TOKEN &&
    process.env.X_ACCESS_TOKEN_SECRET;

  if (oauth1) {
    const client = new TwitterApi({
      appKey: process.env.X_API_KEY,
      appSecret: process.env.X_API_KEY_SECRET,
      accessToken: process.env.X_ACCESS_TOKEN,
      accessSecret: process.env.X_ACCESS_TOKEN_SECRET,
    });
    return { client: client.readWrite, mode: 'oauth1' };
  }

  const clientId = process.env.X_CLIENT_ID;
  const clientSecret = process.env.X_CLIENT_SECRET;
  const accessToken = process.env.X_ACCESS_TOKEN;
  const refreshToken = process.env.X_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !accessToken) {
    throw new Error('Missing OAuth2 env vars: X_CLIENT_ID, X_CLIENT_SECRET, X_ACCESS_TOKEN');
  }

  let client = new TwitterApi({
    clientId,
    clientSecret,
    accessToken,
    refreshToken,
  });

  if (refreshToken) {
    try {
      const refreshed = await client.refreshOAuth2Token();
      client = refreshed.client;
      if (refreshed.refreshToken && refreshed.refreshToken !== refreshToken) {
        logFn(
          buildLogEntry('bootstrap', {
            event: 'refresh_token_rotated',
            message: 'Refresh token rotated; update GitHub Secrets with the new value',
          })
        );
      }
    } catch (error) {
      logFn(
        buildLogEntry('bootstrap', {
          event: 'refresh_failed',
          message: error.message,
        })
      );
    }
  }

  return { client: client.readWrite, mode: 'oauth2' };
}

async function uploadMedia(client, mediaPath) {
  const mimeType = mime.lookup(mediaPath) || undefined;
  return client.v1.uploadMedia(mediaPath, mimeType ? { mimeType } : undefined);
}

async function postTweet(client, item, inReplyTo) {
  const mediaIds = [];

  for (const image of item.images) {
    if (!fs.existsSync(image.path)) {
      throw new Error(`Image not found: ${image.path}`);
    }
    const mediaId = await uploadMedia(client, image.path);
    if (image.alt) {
      await client.v1.createMediaMetadata(mediaId, { alt_text: { text: image.alt } });
    }
    mediaIds.push(mediaId);
  }

  if (item.video) {
    if (!fs.existsSync(item.video)) {
      throw new Error(`Video not found: ${item.video}`);
    }
    mediaIds.push(await uploadMedia(client, item.video));
  }

  const payload = {
    text: item.text,
  };

  if (mediaIds.length > 0) {
    payload.media = { media_ids: mediaIds };
  }

  if (inReplyTo) {
    payload.reply = { in_reply_to_tweet_id: inReplyTo };
  }

  const response = await client.v2.tweet(payload);
  return response.data.id;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const tweetsFile = args.file || process.env.TWEETS_FILE || DEFAULT_TWEETS_FILE;
  const runId = DateTime.utc().toFormat('yyyyMMdd_HHmmss');
  const dryRun = ['1', 'true', 'yes'].includes((process.env.DRY_RUN || '').toLowerCase());

  const config = loadYaml(tweetsFile);
  const timezone = config?.timezone || DEFAULT_TIMEZONE;
  const baseDir = path.dirname(tweetsFile);

  if (!config || !Array.isArray(config.tweets)) {
    throw new Error('YAML must include top-level tweets array');
  }

  const tweets = flattenTweets(config.tweets, timezone, baseDir);
  const state = loadState();

  const logFn = (entry) => appendJsonl(LOG_FILE, entry);

  const { client, mode } = await initTwitterClient(logFn);
  logFn(buildLogEntry(runId, { event: 'run_start', mode, tweets_file: tweetsFile }));

  const nowUtc = DateTime.utc();
  let postedCount = 0;

  for (const item of tweets) {
    const scheduleUtc = item.scheduleAt.toUTC();
    const already = state[item.number];
    const parentState = item.parentNumber ? state[item.parentNumber] : null;

    if (already) {
      logFn(
        buildLogEntry(runId, {
          event: 'skip',
          reason: 'already_posted',
          tweet_number: item.number,
          parent_number: item.parentNumber,
          schedule_at: item.scheduleAt.toISO(),
          tweet_id: already.tweetId,
        })
      );
      continue;
    }

    if (scheduleUtc > nowUtc) {
      logFn(
        buildLogEntry(runId, {
          event: 'skip',
          reason: 'not_due',
          tweet_number: item.number,
          parent_number: item.parentNumber,
          schedule_at: item.scheduleAt.toISO(),
        })
      );
      continue;
    }

    if (item.parentNumber && !parentState) {
      logFn(
        buildLogEntry(runId, {
          event: 'skip',
          reason: 'parent_not_posted',
          tweet_number: item.number,
          parent_number: item.parentNumber,
          schedule_at: item.scheduleAt.toISO(),
        })
      );
      continue;
    }

    if (dryRun) {
      logFn(
        buildLogEntry(runId, {
          event: 'dry_run',
          tweet_number: item.number,
          parent_number: item.parentNumber,
          schedule_at: item.scheduleAt.toISO(),
        })
      );
      continue;
    }

    try {
      const tweetId = await postTweet(client, item, parentState?.tweetId);
      postedCount += 1;
      state[item.number] = {
        tweetId,
        postedAt: DateTime.utc().toISO(),
        parentNumber: item.parentNumber,
        scheduleAt: item.scheduleAt.toISO(),
      };
      writeJsonAtomic(STATE_FILE, state);

      logFn(
        buildLogEntry(runId, {
          event: 'posted',
          tweet_number: item.number,
          parent_number: item.parentNumber,
          schedule_at: item.scheduleAt.toISO(),
          tweet_id: tweetId,
        })
      );
    } catch (error) {
      logFn(
        buildLogEntry(runId, {
          event: 'error',
          tweet_number: item.number,
          parent_number: item.parentNumber,
          schedule_at: item.scheduleAt.toISO(),
          message: error.message,
        })
      );
    }
  }

  logFn(buildLogEntry(runId, { event: 'run_end', posted_count: postedCount }));
}

main().catch((error) => {
  const entry = buildLogEntry('bootstrap', { event: 'fatal', message: error.message });
  appendJsonl(LOG_FILE, entry);
  console.error(error);
  process.exitCode = 1;
});
