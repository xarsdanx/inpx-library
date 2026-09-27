/**
 * Default copy shown in the admin panel for the Telegram bot.
 *
 * The bot itself is optional: when `enabled` is off, or when a field is left
 * blank, the bot falls back to the values below. They are plain strings on
 * purpose — no i18n lookup — because they are also sent verbatim to the
 * Telegram API (setMyDescription / setMyShortDescription) and returned by
 * `getMe`, so they must never depend on the admin's active UI locale.
 *
 * Length limits are Telegram's own, enforced server-side before saving:
 *   profileDescription  <= 512 chars, plain text, no HTML
 *   profileShortDescription <= 120 chars, plain text
 *   welcomeMessage      <= 4096 chars, HTML subset (<b>, <i>, <code>)
 */

/** Shown on the bot's "Start" screen before the first message. */
export const TELEGRAM_DEFAULT_PROFILE_DESCRIPTION =
  'Поиск и скачивание книг из библиотеки прямо в Telegram. '
  + 'Найдите книгу по названию или автору и читайте онлайн.';

/** Shown in the bot profile and in link previews. */
export const TELEGRAM_DEFAULT_PROFILE_SHORT =
  'Поиск и скачивание книг прямо в Telegram';

/** Greeting sent in response to /start. */
export const TELEGRAM_DEFAULT_WELCOME = [
  '<b>Добро пожаловать в библиотеку!</b>',
  '',
  'Отправьте название книги или имя автора — я найду их в каталоге.',
  '',
  '<i>Можно написать пару слов, как в обычном поиске.</i>',
  '',
  '<code>/help</code> — список команд'
].join('\n');
