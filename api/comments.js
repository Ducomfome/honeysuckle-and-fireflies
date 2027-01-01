import { put, get, list, del } from '@vercel/blob';
import { metric } from '@vercel/functions';
import { createHash, randomBytes } from 'node:crypto';

const ALLOWED_CHAPTERS = new Set(['1', '2', '3', '4', '5', '6']);
const ALLOWED_COLORS = new Set(['gold', 'blue', 'rose', 'mint', 'violet', 'coral']);
const ALLOWED_TYPES = new Set(['comment', 'annotation']);
const PARA_RE = /^p-\d{1,4}$/;
const ID_RE = /^\d{10,16}-[a-f0-9]{8}$/;

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function sha256(val) {
  if (!val || typeof val !== 'string') return '';
  return createHash('sha256').update(val).digest('hex');
}

function cleanStr(val, maxLen) {
  if (typeof val !== 'string') return '';
  return val.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanBodyText(val, maxLen) {
  if (typeof val !== 'string') return '';
  return val.replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

function publicView(raw, reqHash) {
  return {
    id: raw.id,
    chapter: raw.chapter,
    paragraphId: raw.paragraphId,
    type: raw.type,
    author: raw.author,
    category: raw.category,
    color: raw.color,
    text: raw.text,
    excerpt: raw.excerpt || '',
    createdAt: raw.createdAt,
    canDelete: Boolean(reqHash && raw.tokenHash && raw.tokenHash === reqHash)
  };
}

export async function GET(request) {
  const startedAt = performance.now();
  const url = new URL(request.url);
  const chapter = String(url.searchParams.get('chapter') || '').trim();
  const paragraphId = String(url.searchParams.get('paragraphId') || '').trim();

  if (!ALLOWED_CHAPTERS.has(chapter)) {
    return jsonResp({ ok: false, error: 'Invalid chapter' }, 400);
  }
  if (paragraphId && !PARA_RE.test(paragraphId)) {
    return jsonResp({ ok: false, error: 'Invalid paragraphId' }, 400);
  }

  const reqToken = request.headers.get('x-author-token') || '';
  const reqHash = reqToken ? sha256(reqToken) : '';

  try {
    const prefix = `comments/ch-${chapter}/`;
    const listed = await list({ prefix, limit: 500 });
    const blobs = (listed && Array.isArray(listed.blobs)) ? listed.blobs : [];

    const fetched = await Promise.allSettled(
      blobs.map(async (b) => {
        const res = await get(b.pathname, { access: 'private' });
        if (!res || res.statusCode !== 200 || !res.stream) return null;
        const data = await new Response(res.stream).json();
        return data;
      })
    );

    const items = [];
    for (const r of fetched) {
      if (r.status === 'fulfilled' && r.value && r.value.id) {
        if (!paragraphId || r.value.paragraphId === paragraphId) {
          items.push(publicView(r.value, reqHash));
        }
      }
    }

    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    metric('comments.list', 1, { outcome: 'success', chapter });
    return jsonResp({ ok: true, items }, 200);
  } catch (err) {
    console.error('GET /api/comments failed:', err);
    metric('comments.list', 1, { outcome: 'error', chapter });
    return jsonResp({ ok: false, error: 'Failed to load comments' }, 500);
  } finally {
    metric('comments.duration_ms', performance.now() - startedAt, { method: 'GET' });
  }
}

export async function POST(request) {
  const startedAt = performance.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const chapter = String(body.chapter ?? '').trim();
  const paragraphId = String(body.paragraphId ?? '').trim();
  const type = ALLOWED_TYPES.has(body.type) ? body.type : 'comment';
  const color = ALLOWED_COLORS.has(body.color) ? body.color : 'gold';
  const author = cleanStr(body.author, 32);
  const category = cleanStr(body.category, 28) || (type === 'annotation' ? 'Favorito' : 'Reação');
  const text = cleanBodyText(body.text, 600);
  const excerpt = cleanStr(body.excerpt, 140);
  const clientToken = typeof body.clientToken === 'string'
    ? body.clientToken.slice(0, 128)
    : (request.headers.get('x-author-token') || '').slice(0, 128);

  if (!ALLOWED_CHAPTERS.has(chapter)) {
    return jsonResp({ ok: false, error: 'Invalid chapter' }, 400);
  }
  if (!PARA_RE.test(paragraphId)) {
    return jsonResp({ ok: false, error: 'Invalid paragraphId' }, 400);
  }
  if (!author) {
    return jsonResp({ ok: false, error: 'Name is required' }, 400);
  }
  if (!text) {
    return jsonResp({ ok: false, error: 'Text is required' }, 400);
  }

  try {
    const id = `${Date.now()}-${randomBytes(4).toString('hex')}`;
    const record = {
      id,
      chapter,
      paragraphId,
      type,
      author,
      category,
      color,
      text,
      excerpt,
      createdAt: new Date().toISOString(),
      tokenHash: clientToken ? sha256(clientToken) : ''
    };
    const pathname = `comments/ch-${chapter}/${id}.json`;

    await put(pathname, JSON.stringify(record), {
      access: 'private',
      contentType: 'application/json',
      addRandomSuffix: false
    });

    metric('comments.created', 1, { outcome: 'success', chapter, type });
    return jsonResp({ ok: true, item: publicView(record, record.tokenHash) }, 201);
  } catch (err) {
    console.error('POST /api/comments failed:', err);
    metric('comments.created', 1, { outcome: 'error', chapter, type });
    return jsonResp({ ok: false, error: 'Failed to save comment' }, 500);
  } finally {
    metric('comments.duration_ms', performance.now() - startedAt, { method: 'POST' });
  }
}

export async function DELETE(request) {
  const startedAt = performance.now();
  const url = new URL(request.url);
  const chapter = String(url.searchParams.get('chapter') || '').trim();
  const id = String(url.searchParams.get('id') || '').trim();
  const reqToken = (request.headers.get('x-author-token') || '').slice(0, 128);

  if (!ALLOWED_CHAPTERS.has(chapter) || !ID_RE.test(id)) {
    return jsonResp({ ok: false, error: 'Invalid parameters' }, 400);
  }
  if (!reqToken) {
    return jsonResp({ ok: false, error: 'Missing author token' }, 403);
  }

  try {
    const pathname = `comments/ch-${chapter}/${id}.json`;
    const res = await get(pathname, { access: 'private', useCache: false });
    if (!res || res.statusCode !== 200 || !res.stream) {
      return jsonResp({ ok: false, error: 'Comment not found' }, 404);
    }
    const record = await new Response(res.stream).json();
    if (!record || !record.tokenHash || record.tokenHash !== sha256(reqToken)) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    }
    await del(res.blob?.url || pathname);
    metric('comments.deleted', 1, { outcome: 'success', chapter });
    return jsonResp({ ok: true }, 200);
  } catch (err) {
    console.error('DELETE /api/comments failed:', err);
    metric('comments.deleted', 1, { outcome: 'error', chapter });
    return jsonResp({ ok: false, error: 'Failed to delete comment' }, 500);
  } finally {
    metric('comments.duration_ms', performance.now() - startedAt, { method: 'DELETE' });
  }
}
