// Shared by the HTML renderer and the browser. Input values are literal text,
// never an already encoded query string.
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = value => String(value).replace(/[&<>"']/g, ch => entities[ch]);

// A Scroll Playground share carries the document itself, not a file to fetch.
// Its fragment uses percent encoding, not form encoding (+ is a literal plus).
const playgroundPrefix = 'https://try.scroll.surf/#';
export function playgroundSource(value) {
  if (typeof value !== 'string' || !value.startsWith(playgroundPrefix)) return undefined;
  try {
    return decodeURIComponent(value.slice(playgroundPrefix.length));
  } catch {
    throw Object.assign(new Error('The Playground link must contain percent-encoded UTF-8 Scroll.'), { code: 'bad_input' });
  }
}

const longLink = () => Object.assign(new Error('This embed link exceeds 8 KiB. Put the Scroll on a public HTTPS URL and use source URL mode instead.'), { code: 'link_too_long' });

export function buildLinks(origin, input, format) {
  const fields = Object.keys(input ?? {});
  if (!['png', 'gif', 'mp4'].includes(format) || fields.length !== 1 || !['source', 'url'].includes(fields[0])) {
    throw Object.assign(new Error('Choose one input and a supported format.'), { code: 'bad_input' });
  }
  const key = fields[0];
  const value = input[key];
  if (typeof value === 'string' && value.length > 8192) throw longLink();
  if (typeof value !== 'string' || !value.trim() || /[\u0000\uD800-\uDFFF]/u.test(value)) {
    throw Object.assign(new Error('Enter nonempty Unicode text without NUL characters.'), { code: 'bad_input' });
  }
  const base = new URL(origin);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw Object.assign(new Error('The public origin must be an HTTP or HTTPS origin.'), { code: 'render_failed' });
  }
  const query = '?' + new URLSearchParams([[key, value]]).toString();
  const mediaPath = `/media/render.${format}`;
  // Form serialization is ASCII. The media and poster routes tie for the
  // longest request target; neither the origin nor a hostname counts.
  if (mediaPath.length + query.length > 8192) throw longLink();
  const link = path => base.origin + path + query;
  const media = link(mediaPath);
  const share = link(`/view/${format}`);
  const poster = link('/media/render.png');
  const socialPoster = link('/media/poster.png');
  const snippet = format === 'mp4'
    ? `<video controls playsinline poster="${escapeHtml(poster)}" src="${escapeHtml(media)}"></video>`
    : `[![Demo](${media})](${share})`;
  return { media, share, poster, socialPoster, snippet,
    player: link('/view/player'), stream: link('/media/render.mp4'), oembed: link('/view/oembed') };
}

// Use the serving origin for page requests (including through a loopback
// forward). Only the copied links and share metadata use the public origin.
export function localPath(absoluteUrl) {
  const { pathname, search } = new URL(absoluteUrl);
  return pathname + search;
}
