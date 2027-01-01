// Translates stories into Arabic with Workers AI. When the free daily allowance is used up, or the
// answer is not usable, the English story stays.
import { STORY_QUEUE_KV_KEY, needsArabicStory, storyKey } from "../shared/stories.mjs";

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const INSTRUCTIONS = `أنت مترجم محترف لقصص الأفلام والمسلسلات في منصات المشاهدة العربية. تصلك قصة عمل بالإنجليزية فترجمها إلى عربية فصحى سلسة وطبيعية.
- لا تضف معلومة ولا تحذف شيئًا ولا تشرح.
- ترجم المعنى لا الكلمات: التعابير الاصطلاحية بما يقابلها في العربية.
- انتبه إلى الضمائر الإنجليزية: من أشير إليه بـ he مذكر، ومن أشير إليها بـ she مؤنث.
- اكتب أسماء الأشخاص والأماكن بحروف عربية.
- استخدم الأرقام 0-9.
- أخرج نص القصة المترجم وحده، بلا عنوان ولا مقدمة ولا علامات تنسيق.`;
const DAY_SEC = 86400;
const KEEP_SEC = 90 * DAY_SEC;
const KEEP_UNUSABLE_SEC = 7 * DAY_SEC; // then it is tried again
const PAGE_KEEP_SEC = 30 * DAY_SEC;
const PAGE_RETRY_SEC = 600;
const PAGE_PENDING_SEC = 60;
const FAILED = "failed"; // kept in place of a story until the next try
// A page waits this long for its first translation. It goes on after that, for the next visit.
const PAGE_WAIT_MS = 2500;
// Every stored translation is a KV write, and the free plan has 1000 a day: at most 288 of them go here.
const STORIES_PER_RUN = 6;
const CRON_INTERVAL_MS = 30 * 60 * 1000;
const KV_KEYS_PER_READ = 100;

// The translation in an answer of the model, or "" if it cannot be shown.
export function readTranslation(answer, source) {
  const choice = answer?.choices?.[0];
  const text = String(choice?.message?.content ?? answer?.response ?? "").replace(/\s+/g, " ").trim();
  const letters = text.match(/\p{L}/gu) || [], arabic = text.match(/\p{Script=Arabic}/gu) || [];
  const isCutOff = choice?.finish_reason === "length";
  const isStory = letters.length > 0 && arabic.length >= letters.length * 0.85 && text.length >= source.length * 0.4 && text.length <= source.length * 2;
  // A heading or a note of the model's own, or markup.
  const hasExtras = /^(?:ال)?(?:عنوان|نص|ترجمة|قصة)(?: [^:]{0,20})?:|[*#`<>{}]/.test(text);
  return isStory && !isCutOff && !hasExtras ? text : "";
}

async function translate(ai, text, title) {
  const answer = await ai.run(MODEL, {
    messages: [
      { role: "system", content: `${INSTRUCTIONS}${title ? `\n\nعنوان العمل، للفهم فقط ولا تكتبه: ${title}` : ""}` },
      { role: "user", content: text }
    ],
    temperature: 0.2, max_tokens: 1200, chat_template_kwargs: { enable_thinking: false }
  });
  return readTranslation(answer, text);
}

// Runs with the cron: translates what the scanner found without an Arabic story in the lists.
// A story can fail every time. So that it does not hold up the others, every run starts at another
// story and passes over one failure. After a second one the service or the allowance is the reason.
export async function translateQueuedStories(env, nowMs = Date.now()) {
  const counts = { translated: 0, unusable: 0 };
  const kv = env?.EARLY_KV;
  if (!env?.AI || !kv) return counts;
  const queue = await kv.get(STORY_QUEUE_KV_KEY, "json");
  const stories = (Array.isArray(queue?.stories) ? queue.stories : []).filter((story) => needsArabicStory(story?.text)).slice(0, KV_KEYS_PER_READ);
  if (!stories.length) return counts;
  const stored = await kv.get(stories.map(({ text }) => storyKey(text)), "json"); // one call for all of them
  const waiting = stories.filter(({ text }) => !stored.get(storyKey(text)));
  const start = Math.floor(nowMs / CRON_INTERVAL_MS) % (waiting.length || 1);
  let hasFailed = false;
  for (const { text, title } of [...waiting.slice(start), ...waiting.slice(0, start)].slice(0, STORIES_PER_RUN)) {
    let ar;
    try { ar = await translate(env.AI, text, title); } catch (error) {
      if (hasFailed) throw error;
      hasFailed = true;
      continue;
    }
    await kv.put(storyKey(text), JSON.stringify({ ar }), { expirationTtl: ar ? KEEP_SEC : KEEP_UNUSABLE_SEC });
    counts[ar ? "translated" : "unusable"]++;
  }
  return counts;
}

// The Arabic story for a page, or the English one. `retryAfterSec`: a later visit can have the Arabic
// one, so the page should not be kept for longer. Translations for pages stay in the edge cache: a
// visitor cannot use up the KV writes.
export async function findArabicStory(text, title, { env, cache, ctx, origin }) {
  if (!needsArabicStory(text) || !env?.AI) return { text };
  const key = storyKey(text), cacheKey = new Request(`${origin}/__story/${encodeURIComponent(key)}`);
  const keep = (ar, maxAge) => cache?.put(cacheKey, new Response(ar, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": `public, max-age=${maxAge}` } }));
  const lookup = (async () => {
    try {
      const saved = await cache?.match(cacheKey);
      if (saved) { const ar = await saved.text(); return ar === FAILED ? null : ar; }
      const stored = await env.EARLY_KV?.get(key, "json");
      const ar = stored ? stored.ar : await translate(env.AI, text, title);
      await keep(ar, ar ? PAGE_KEEP_SEC : DAY_SEC);
      return ar;
    } catch {
      try { await keep(FAILED, PAGE_RETRY_SEC); } catch { /* the next visit asks again */ }
      return null;
    }
  })();
  ctx?.waitUntil?.(lookup);
  const ar = await Promise.race([lookup, new Promise((resolve) => setTimeout(resolve, PAGE_WAIT_MS))]);
  return { text: ar || text, retryAfterSec: ar === undefined ? PAGE_PENDING_SEC : ar === null ? PAGE_RETRY_SEC : undefined };
}
