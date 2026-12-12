import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { validToolArguments } from '@/lib/workflow/mcp-contract';
import { channelsShare, resolveChannelsVideo } from '@/lib/parse/wechat-channels-mcp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const version = '1.0.0';
const name = 'auto-parse-wechat-channels';
const headers = { 'Cache-Control': 'no-store' };
const tools = [
  {
    name: 'get_version',
    description: 'Return the WeChat Channels parser version and deployed revision.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'parse_wechat_channels_video',
    description: 'Resolve a public WeChat Channels share link to metadata and a verified MP4 copied to the configured R2 media host. A cover without an MP4 is reported as a tool error.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', maxLength: 2048 } },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
];

function authorize(req: Request) {
  const origin = req.headers.get('origin');
  if (origin && !['https://auto-parse-v2.vyibc.com', 'http://127.0.0.1:11007'].includes(origin)) return 403;
  let token: string;
  try {
    token = readFileSync(process.env.WECHAT_CHANNELS_MCP_TOKEN_FILE || '', 'utf8').trim();
  } catch {
    return 503;
  }
  if (!token) return 503;
  const received = Buffer.from(req.headers.get('authorization') || '');
  const expected = Buffer.from('Bearer ' + token);
  return received.length === expected.length && timingSafeEqual(received, expected) ? 200 : 401;
}

function release() {
  let meta: { deploy_id?: string; git_commit?: string; deployed_at?: string } = {};
  try {
    meta = JSON.parse(readFileSync(process.env.WECHAT_CHANNELS_RELEASE_METADATA || '', 'utf8'));
  } catch {}
  return {
    version, server_version: version, server: name,
    deploy_id: meta.deploy_id ?? null, git_commit: meta.git_commit ?? null,
    deployed_at: meta.deployed_at ?? null,
    changelog_zh: '新增微信视频号短链解析、可播放 MP4 验证与 R2 下载地址。',
  };
}

export async function GET(req: Request) {
  const auth = authorize(req);
  return new Response(null, { status: auth === 200 ? 405 : auth, headers: { ...headers, Allow: 'POST' } });
}

export async function POST(req: Request) {
  const auth = authorize(req);
  if (auth !== 200) return Response.json({ error: 'wechat_channels_auth' }, { status: auth, headers });
  if (!req.headers.get('content-type')?.includes('application/json')) {
    return Response.json({ error: 'json_required' }, { status: 415, headers });
  }
  if (Number(req.headers.get('content-length')) > 16384) {
    return Response.json({ error: 'request_too_large' }, { status: 413, headers });
  }
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 16384) return Response.json({ error: 'request_too_large' }, { status: 413, headers });
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400, headers });
  }
  const id = message?.id ?? null;
  const rpc = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result }, { headers });
  const error = (code: number, message: string) =>
    Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { headers });

  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') return error(-32600, 'Invalid request');
  if (message.id === undefined) return new Response(null, { status: 202, headers });
  if (message.method === 'initialize') {
    const proposed = message.params?.protocolVersion;
    return rpc({
      protocolVersion: ['2025-03-26', '2025-06-18', '2025-11-25'].includes(proposed) ? proposed : '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name, version },
    });
  }
  if (message.method === 'ping') return rpc({});
  if (message.method === 'tools/list') return rpc({ tools });
  if (message.method !== 'tools/call') return error(-32601, 'Method not found');

  const tool = tools.find(({ name }) => name === message.params?.name);
  const args = message.params?.arguments ?? {};
  if (!tool || !validToolArguments(tool.inputSchema, args)) return error(-32602, 'Invalid tool or arguments');
  let data;
  if (tool.name === 'get_version') {
    data = release();
  } else {
    const share = channelsShare(args.url);
    if (!share) return error(-32602, 'Expected a public HTTPS WeChat Channels share URL');
    data = { ...await resolveChannelsVideo(share), server_version: version };
  }
  return rpc({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: 'ok' in data && !data.ok });
}
