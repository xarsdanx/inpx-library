/**
 * Browser globals for book URLs. Loaded before app.js.
 * Mirrors src/utils/book-ref.js plus the bookmarks endpoint.
 */
function ref(id) {
  if (id === null || id === undefined) return '';
  return encodeURIComponent(String(id));
}
function encodeBookRef(id) { return ref(id); }
function bookPagePath(id, suffix) {
  suffix = suffix || '';
  var tail = suffix ? (String(suffix).charAt(0) === '/' ? String(suffix) : '/' + suffix) : '';
  return '/book/' + ref(id) + tail;
}
function readPagePath(id, query) {
  var base = '/read/' + ref(id);
  var q = String(query || '').replace(/^[?&]+/, '');
  return q ? base + '?' + q : base;
}
function apiBookPath(id, variant) {
  return '/api/books/' + ref(id) + '/' + variant;
}
function downloadBookPath(id, query) {
  var base = '/download/' + ref(id);
  var q = String(query || '').replace(/^[?&]+/, '');
  return q ? base + '?' + q : base;
}
function apiBookmarkPath(id) {
  return '/api/bookmarks/' + ref(id);
}
