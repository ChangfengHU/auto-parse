import axios from 'axios';
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { parseWechat } from '@/lib/parsers/wechat-playwright';
import { uploadFromFile } from '@/lib/oss';

const maxBytes = 100 * 1024 * 1024;

export function channelsShare(input: unknown) {
  if (typeof input !== 'string' || input.length > 2048) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    const id = url.hostname === 'weixin.qq.com'
      ? url.pathname.match(/^\/sph\/([a-zA-Z0-9]{4,80})\/?$/)?.[1]
      : url.hostname === 'channels.weixin.qq.com' && url.pathname === '/finder-preview/pages/sph'
        ? url.searchParams.get('id')
        : null;
    if (id && /^[a-zA-Z0-9]{4,80}$/.test(id)) return { id, url: 'https://weixin.qq.com/sph/' + id };
  } catch {}
  return null;
}

function mediaSource(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !['qq.com', 'wechat.com', 'weixinbridge.com'].some(host => url.hostname === host || url.hostname.endsWith('.' + host))) {
    throw new Error('unsupported_video_source');
  }
  return url;
}

async function downloadVideo(source: string, target: string) {
  let url = mediaSource(source);
  const signal = AbortSignal.timeout(35000);
  for (let hops = 0; hops <= 3; hops += 1) {
    const response = await axios.get(url.href, {
      responseType: 'stream', maxRedirects: 0, signal, validateStatus: () => true,
      headers: { Referer: 'https://channels.weixin.qq.com/' },
    });
    if (response.status >= 300 && response.status < 400 && response.headers.location) {
      response.data.destroy();
      url = mediaSource(new URL(response.headers.location, url).href);
      continue;
    }
    if (response.status !== 200 || Number(response.headers['content-length']) > maxBytes) {
      response.data.destroy();
      throw new Error('video_download_rejected');
    }
    let size = 0;
    const limit = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > maxBytes) return done(new Error('video_size_limit'));
        return done(null, chunk);
      },
    });
    await pipeline(response.data, limit, createWriteStream(target, { flags: 'wx' }), { signal });
    return;
  }
  throw new Error('video_redirect_limit');
}

let active = false;

export async function resolveChannelsVideo(share: NonNullable<ReturnType<typeof channelsShare>>) {
  if (active) return { ok: false, code: 'parser_busy', retryAfterSec: 8 };
  active = true;
  let temp: string | undefined;
  let stage = 'parse';
  let metadata: { title: string; author: string; coverUrl: string; sourceUrl: string } | undefined;
  try {
    const parsed = await parseWechat(share.url);
    metadata = {
      title: parsed.title || '', author: parsed.author?.name || '',
      coverUrl: parsed.coverUrl || '', sourceUrl: share.url,
    };
    const source = 'videoUrl' in parsed ? parsed.videoUrl : undefined;
    if (!source) {
      const reason = 'feedUnavailableReason' in parsed ? parsed.feedUnavailableReason : undefined;
      return { ok: false, code: 'video_stream_unavailable', stage, metadata,
        hint: reason === 'profile api http 401' ? '视频流查询未通过认证，请核对托管腾讯元宝登录与备用接口。' : '本次只获取到作品页面信息，请检查视频流来源。' };
    }
    stage = 'download';
    temp = await mkdtemp(join(tmpdir(), 'wechat-channels-'));
    const path = join(temp, 'video.mp4');
    await downloadVideo(source, path);
    stage = 'verify';
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile('/usr/bin/ffprobe', [
        '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height:format=format_name,duration',
        '-of', 'json', path,
      ], { timeout: 12000 }, (error, output, stderr) => {
        if (!error) return resolve(output);
        const reason = error.killed ? 'timeout' : stderr.includes('moov atom not found') ? 'missing_moov' : 'probe_error';
        console.warn('[wechat channels mcp] ffprobe failed', { shareId: share.id, reason, exitCode: error.code });
        reject(error);
      });
    });
    const video = JSON.parse(stdout);
    const stream = video.streams?.[0];
    const duration = Number(video.format?.duration);
    if (!video.format?.format_name?.split(',').includes('mp4') || !stream?.codec_name ||
        !stream.width || !stream.height || !Number.isFinite(duration) || duration <= 0) {
      return { ok: false, code: 'mp4_validation_failed', stage, metadata };
    }
    stage = 'store';
    const downloadUrl = await uploadFromFile(path, 'wechat-channels-' + share.id + '.mp4', 'video/mp4', { provider: 'r2' });
    return { ok: true, ...metadata, downloadUrl, durationSeconds: duration, width: stream.width, height: stream.height };
  } catch {
    const code = stage === 'verify' ? 'mp4_validation_failed' : 'video_' + stage + '_failed';
    return { ok: false, code, stage, metadata };
  } finally {
    active = false;
    if (temp) await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
