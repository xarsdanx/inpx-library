/**
 * Single source of truth for every URL that addresses a book: the book page,
 * the reader, the per-book API (covers, details, content) and the download
 * endpoint.
 *
 * Templates used to inline `encodeURIComponent(book.id)` at each call site,
 * which drifted: a book id containing a slash or a `#` produced a working link
 * in one template and a broken one in another. Every such literal now goes
 * through here instead.
 *
 * Pure string builders with no dependencies, so the module is safe to import
 * from server templates and from the browser bundle alike.
 *
 * Route shapes are fixed by the router:
 *   GET /book/:id          GET /read/:id
 *   GET /download/:id      GET /api/books/:id/:variant
 */

/**
 * Normalise a raw catalog book id into a single URL path segment.
 * @param {unknown} id
 * @returns {string} percent-encoded segment ('' for null/undefined)
 */
function ref(id) {
  if (id === null || id === undefined) return '';
  return encodeURIComponent(String(id));
}

/**
 * Encode a book id for use inside a data-* attribute, where the value is
 * escaped again by the caller.
 * @param {unknown} id
 * @returns {string}
 */
export function encodeBookRef(id) {
  return ref(id);
}

/**
 * Path of the book detail page.
 * @param {unknown} id
 * @param {string} [suffix] extra sub-path, e.g. '/edit'
 * @returns {string}
 */
export function bookPagePath(id, suffix = '') {
  const tail = suffix ? (String(suffix).startsWith('/') ? String(suffix) : `/${suffix}`) : '';
  return `/book/${ref(id)}${tail}`;
}

/**
 * Path of the in-browser reader. Callers append their own query string
 * (`?pos=...`) when they need to resume at a stored position.
 * @param {unknown} id
 * @param {string} [query] optional query, with or without a leading '?'
 * @returns {string}
 */
export function readPagePath(id, query = '') {
  const base = `/read/${ref(id)}`;
  const q = String(query || '').replace(/^[?&]+/, '');
  return q ? `${base}?${q}` : base;
}

/**
 * Path of a per-book API endpoint.
 * @param {unknown} id
 * @param {string} variant e.g. 'cover', 'cover-thumb', 'details'
 * @returns {string}
 */
export function apiBookPath(id, variant) {
  return `/api/books/${ref(id)}/${variant}`;
}

/**
 * Path of the single-file download endpoint.
 * @param {unknown} id
 * @param {string} [query] e.g. 'format=fb2' — a leading '?' or '&' is optional
 * @returns {string}
 */
export function downloadBookPath(id, query = '') {
  const base = `/download/${ref(id)}`;
  const q = String(query || '').replace(/^[?&]+/, '');
  return q ? `${base}?${q}` : base;
}
