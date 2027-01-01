// Arabic stories for titles whose story TMDB has only in English. The Worker translates them
// (src/worker/story-translator.mjs); the scanner puts them into the lists that it publishes.
import { isArabicText } from "./search-text.mjs";

// A translation is stored under a key made from the English text, so a story that changes on TMDB is
// translated again. Outside LOCK_NAMESPACE: the scanner reads every key there as an early release.
const STORY_KV_PREFIX = "story-ar:v1:";
export const STORY_QUEUE_KV_KEY = "story-queue:v1";
const MIN_STORY_LENGTH = 20;

// cyrb53: 53 bits are plenty for a few thousand stories.
function hashText(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
export const storyKey = (text) => STORY_KV_PREFIX + hashText(text.trim());
export const needsArabicStory = (text) => typeof text === "string" && text.trim().length >= MIN_STORY_LENGTH && !isArabicText(text);

// A list keeps only the beginning of a long story, up to a whole word.
export function shortenStory(text, maxLength = 500) {
  if (text.length <= maxLength) return text;
  const cut = text.slice(0, maxLength), lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxLength / 2 ? cut.slice(0, lastSpace) : cut).replace(/[\s,،;:.-]+$/, "")}…`;
}
