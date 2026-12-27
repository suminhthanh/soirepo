import type { FocusKind } from "@soirepo/intake";

export interface TelegramMessageEntity {
  type: "url" | "text_link" | "bot_command" | "mention" | string;
  offset: number;
  length: number;
  url?: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: { id: number; is_bot?: boolean };
  sender_chat?: { id: number; type: string };
  chat: { id: number; type: "private" | "group" | "supergroup" | "channel" };
  text?: string;
  caption?: string;
  entities?: TelegramMessageEntity[];
  caption_entities?: TelegramMessageEntity[];
  message_thread_id?: number;
  reply_to_message?: { text?: string };
  forward_origin?: unknown;
}

export interface TelegramCallbackQuery {
  id: string;
  from: { id: number; is_bot?: boolean };
  message?: { message_id: number; chat: { id: number; type: string } };
  data?: string;
}

export interface TelegramInlineQuery {
  id: string;
  from: { id: number; is_bot?: boolean };
  query: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  inline_query?: TelegramInlineQuery;
  guest_message?: {
    guest_query_id: string;
    from_id?: number;
    text: string;
  };
}

export type BotCommandName =
  | "start"
  | "help"
  | "privacy"
  | "consent"
  | "revoke"
  | "delete"
  | "scan"
  | "review"
  | "license"
  | "compare"
  | "watch"
  | "unwatch"
  | "watches"
  | "status"
  | "quota"
  | "cancel"
  | "video"
  | "appeal"
  | "remove";

export interface ParsedTelegramCommand {
  command: BotCommandName | null;
  args: string;
  mentionedBot: boolean;
  url: string | null;
  focus: FocusKind;
  promptLengthOutsideUrl: number;
  videoIntentRequested: boolean;
}

const FOCUS_PATTERNS: Array<{ focus: FocusKind; re: RegExp }> = [
  { focus: "network", re: /\b(mạng|network|egress|domain|url|http)\b/i },
  { focus: "secrets", re: /\b(secret|token|key|mật khẩu|credential|env)\b/i },
  { focus: "filesystem", re: /\b(file|tệp|ghi|đọc|filesystem|fs)\b/i },
  { focus: "license", re: /\b(license|giấy phép|bản quyền)\b/i },
  { focus: "self_host", re: /\b(self[- ]?host|tự host|deploy)\b/i }
];

const VIDEO_INTENT_RE = /\b(video|shorts|60s|tạo video|xuất video)\b/i;

const KNOWN_COMMANDS = new Set<BotCommandName>([
  "start",
  "help",
  "privacy",
  "consent",
  "revoke",
  "delete",
  "scan",
  "review",
  "license",
  "compare",
  "watch",
  "unwatch",
  "watches",
  "status",
  "quota",
  "cancel",
  "video",
  "appeal",
  "remove"
]);

export function extractUrlFromMessage(msg: Pick<TelegramMessage, "text" | "caption" | "entities" | "caption_entities">): string | null {
  const raw = (msg.text ?? msg.caption ?? "").trim();
  const entities = msg.text ? msg.entities : msg.caption_entities;
  if (Array.isArray(entities)) {
    for (const ent of entities) {
      if (ent.type === "text_link" && ent.url) return ent.url;
      if (ent.type === "url" && raw.length >= ent.offset + ent.length) {
        return raw.slice(ent.offset, ent.offset + ent.length);
      }
    }
  }
  const urlMatch = raw.match(/https?:\/\/[^\s]+/);
  return urlMatch ? urlMatch[0] : null;
}

export function extractUrlAndFocus(rawText: string): { url: string | null; focus: FocusKind } {
  const urlMatch = rawText.match(/https?:\/\/[^\s]+/);
  const url = urlMatch ? urlMatch[0] : null;
  const withoutUrl = url ? rawText.replace(url, " ") : rawText;
  for (const { focus, re } of FOCUS_PATTERNS) {
    if (re.test(withoutUrl)) return { url, focus };
  }
  return { url, focus: "summary" };
}

/**
 * 02.1b: Local-only Telegram command, mention, entity URL, focus, and prompt-length parser.
 * Never sends Telegram text to an LLM.
 */
export function parseTelegramMessage(
  msg: Pick<TelegramMessage, "text" | "caption" | "entities" | "caption_entities">,
  botUsername = "SoiRepoBot"
): ParsedTelegramCommand {
  const raw = (msg.text ?? msg.caption ?? "").trim();
  const url = extractUrlFromMessage(msg);
  const mentionRe = new RegExp(`@${botUsername}\\b`, "i");
  const mentionedBot = mentionRe.test(raw);

  let command: BotCommandName | null = null;
  let args = raw;
  const cmdMatch = raw.match(/^\/([a-z_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (cmdMatch) {
    const cmdName = cmdMatch[1]!.toLowerCase() as BotCommandName;
    const targetBot = cmdMatch[2];
    if ((!targetBot || targetBot.toLowerCase() === botUsername.toLowerCase()) && KNOWN_COMMANDS.has(cmdName)) {
      command = cmdName;
      args = (cmdMatch[3] ?? "").trim();
    }
  }

  const withoutUrl = (url ? raw.replace(url, " ") : raw).replace(mentionRe, " ").trim();
  const { focus } = extractUrlAndFocus(withoutUrl);
  const promptLengthOutsideUrl = withoutUrl.replace(/^\/[a-z_]+(?:@[a-zA-Z0-9_]+)?\s*/i, "").trim().length;
  const videoIntentRequested = command === "video" || VIDEO_INTENT_RE.test(withoutUrl);

  return {
    command,
    args,
    mentionedBot,
    url,
    focus,
    promptLengthOutsideUrl,
    videoIntentRequested
  };
}
