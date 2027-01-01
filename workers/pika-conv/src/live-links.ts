/**
 * Links in a Cloud or Bot answer: Agent threads (`[title](agent:ID)`) and Cloud documents (`[title](doc_ID)`).
 * The text is fixed so the prompt prefix caches, and every persona measurement counts it the same way.
 */
export const LIVE_LINKS_SECTION_KEY = "live_links";

export const LIVE_LINKS_PROMPT = `Link Agents and documents instead of raw ids: \`[title](agent:ID)\`, \`[title](doc_ID)\`. Use only ids given or read with a tool. Never put these links in text sent with a tool (rooms, documents, comments).`;
