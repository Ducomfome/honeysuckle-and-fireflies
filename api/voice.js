import { get, put } from '@vercel/blob';
import { metric } from '@vercel/functions';
import { createHash } from 'node:crypto';
import { VOICE_IDS, VOICE_CATALOG } from './_voice-data.js';

const ALLOWED_CHAPTERS = new Set(['1', '2', '3', '4', '5', '6']);
const ALLOWED_LANGS = new Set(['pt', 'en']);
const PARA_RE = /^p-\d{1,4}$/;

const TTS_MODEL = 'eleven_v4';
const TTS_FORMAT = 'mp3_44100_128';
const VOICE_PROFILES = {
  lottie:    { stability: 0.35, similarity_boost: 0.88 },
  natalie:   { stability: 0.42, similarity_boost: 0.90 },
  taissa:    { stability: 0.50, similarity_boost: 0.88 },
  van:       { stability: 0.34, similarity_boost: 0.88 },
  shauna:    { stability: 0.48, similarity_boost: 0.90 },
  jackie:    { stability: 0.30, similarity_boost: 0.88 },
  misty:     { stability: 0.25, similarity_boost: 0.88 },
  travis:    { stability: 0.55, similarity_boost: 0.90 },
  akilah:    { stability: 0.38, similarity_boost: 0.88 },
  mari:      { stability: 0.32, similarity_boost: 0.88 },
  laura_lee: { stability: 0.40, similarity_boost: 0.88 }
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export async function GET(request) {
  const startedAt = performance.now();
  const url = new URL(request.url);
  const ch = String(url.searchParams.get('ch') || '').trim();
  const p = String(url.searchParams.get('p') || '').trim();
  const lang = String(url.searchParams.get('lang') || 'pt').trim().toLowerCase();

  if (!ALLOWED_CHAPTERS.has(ch) || !PARA_RE.test(p) || !ALLOWED_LANGS.has(lang)) {
    return jsonResp({ ok: false, error: 'Invalid parameters' }, 400);
  }

  const entry = VOICE_CATALOG[ch]?.[p];
  if (!entry || !entry.s) {
    return jsonResp({ ok: false, error: 'Dialogue line not found' }, 404);
  }

  if (entry.s === 'laura_lee') {
    const staticUrl = new URL(`/assets/voices/laura_lee/ch${ch}-${p}-${lang}.mp3`, url.origin);
    metric('voice.play', 1, { outcome: 'success', cache: 'static', lang, speaker: 'laura_lee' });
    return Response.redirect(staticUrl.toString(), 302);
  }

  const voiceId = VOICE_IDS[entry.s];
  const spokenText = (lang === 'en' ? entry.en : entry.pt || '').trim();
  const prevContext = (lang === 'en' ? entry.ce : entry.cp || '').trim();
  const voiceSettings = VOICE_PROFILES[entry.s] || { stability: 0.40, similarity_boost: 0.88 };
  if (!voiceId || !spokenText) {
    return jsonResp({ ok: false, error: 'Voice or text unavailable' }, 404);
  }

  const hash8 = createHash('sha256')
    .update(`${voiceId}|${TTS_MODEL}|v3|${voiceSettings.stability}|${lang}|${spokenText}|${prevContext}`)
    .digest('hex')
    .slice(0, 8);
  const pathname = `voices/v3/ch-${ch}/${p}-${lang}-${entry.s}-${hash8}.mp3`;

  // 1) Serve from permanent Vercel Blob cache (0 ElevenLabs credits spent)
  try {
    const cached = await get(pathname, { access: 'private' });
    if (cached && cached.statusCode === 200 && cached.stream) {
      metric('voice.play', 1, { outcome: 'success', cache: 'hit', lang, speaker: entry.s });
      metric('voice.duration_ms', performance.now() - startedAt, { cache: 'hit', lang });
      return new Response(cached.stream, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Voice-Cache': 'HIT',
          'X-Voice-Speaker': entry.s
        }
      });
    }
  } catch (cacheErr) {
    // Non-fatal: fall through to ElevenLabs generation
  }

  // 2) Cache miss: synthesize once via ElevenLabs
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    metric('voice.play', 1, { outcome: 'error', cache: 'miss', lang, speaker: entry.s });
    return jsonResp({ ok: false, error: 'Voice service not configured' }, 503);
  }

  try {
    const elUrl = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${TTS_FORMAT}`;
    const elResp = await fetch(elUrl, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg'
      },
      body: JSON.stringify({
        text: spokenText,
        model_id: TTS_MODEL,
        language_code: lang,
        voice_settings: voiceSettings,
        ...(prevContext ? { previous_text: prevContext } : {})
      })
    });

    if (!elResp.ok) {
      const errText = (await elResp.text().catch(() => '')).slice(0, 300);
      console.error(`ElevenLabs TTS ${elResp.status} (${entry.s}/${ch}/${p}/${lang}):`, errText);
      metric('voice.play', 1, { outcome: 'error', cache: 'miss', lang, speaker: entry.s });
      return jsonResp({ ok: false, error: 'Synthesis failed' }, 502);
    }

    const buf = Buffer.from(await elResp.arrayBuffer());
    if (buf.length < 512) {
      metric('voice.play', 1, { outcome: 'error', cache: 'miss', lang, speaker: entry.s });
      return jsonResp({ ok: false, error: 'Empty audio response' }, 502);
    }

    // 3) Save permanently to Vercel Blob (non-fatal if write hiccups)
    try {
      await put(pathname, buf, {
        access: 'private',
        contentType: 'audio/mpeg',
        addRandomSuffix: false
      });
    } catch (putErr) {
      console.error('Blob cache write failed:', putErr?.message || putErr);
    }

    metric('voice.play', 1, { outcome: 'success', cache: 'miss', lang, speaker: entry.s });
    metric('voice.duration_ms', performance.now() - startedAt, { cache: 'miss', lang });
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Voice-Cache': 'MISS',
        'X-Voice-Speaker': entry.s
      }
    });
  } catch (err) {
    console.error('GET /api/voice failed:', err);
    metric('voice.play', 1, { outcome: 'error', cache: 'miss', lang, speaker: entry.s });
    return jsonResp({ ok: false, error: 'Voice generation error' }, 500);
  }
}
