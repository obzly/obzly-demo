// Failure screenshots of browser runs, drawn: the demo has no browser to take
// them. The id a run names carries all there is to draw, so the screenshot
// endpoint stores nothing. The pages are Harborline's (made up).

export interface Shot {
  viewport: 'desktop' | 'mobile';
  /** app: the order summary failed; gateway: a 503; blank: no answer; loaded: the page itself. */
  kind: 'app' | 'gateway' | 'blank' | 'loaded';
  t: number;
  url: string;
}

const KEPT_MS = 14 * 86_400_000;

// URL-safe base64: the id is a path segment.
const toBase64 = (text: string) =>
  btoa(encodeURIComponent(text)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64 = (text: string) =>
  decodeURIComponent(atob(text.replace(/-/g, '+').replace(/_/g, '/')));

export const screenshotId = ({ viewport, kind, t, url }: Shot): string =>
  `shot~${viewport}~${kind}~${t}~${toBase64(url)}`;

/** The shot an id names, or undefined when it isn't one or is past the 14 days kept. */
export function parseShot(id: string, now = Date.now()): Shot | undefined {
  const match = /^shot~(desktop|mobile)~(app|gateway|blank|loaded)~(\d+)~([\w-]+)$/.exec(id);
  if (!match) return undefined;
  const [, viewport, kind, at, encoded] = match;
  const t = Number(at);
  if (now - t > KEPT_MS) return undefined;
  try {
    const url = fromBase64(encoded);
    return { viewport: viewport as Shot['viewport'], kind: kind as Shot['kind'], t, url };
  } catch {
    return undefined;
  }
}

const escape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function screenshotSvg(shot: Shot): string {
  const mobile = shot.viewport === 'mobile';
  const [width, height] = mobile ? [390, 844] : [1366, 768];
  const margin = mobile ? 20 : 283;
  const column = width - 2 * margin;
  let host = shot.url;
  let path = '/';
  try {
    ({ hostname: host, pathname: path } = new URL(shot.url));
  } catch {
    /* a template the probe would fill in */
  }
  const text = (x: number, y: number, size: number, value: string, extra = '') =>
    `<text x="${x}" y="${y}" font-size="${size}" ${extra}>${escape(value)}</text>`;
  const box = (x: number, y: number, w: number, h: number, fill: string, extra = '') =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${fill}" ${extra}/>`;
  const parts: string[] = [`<rect width="${width}" height="${height}" fill="#ffffff"/>`];

  if (shot.kind === 'blank') {
    parts.push(
      text(margin, 200, mobile ? 20 : 26, "This site can't be reached", 'font-weight="700"'),
      text(margin, 236, mobile ? 13 : 16, `${host} took too long to respond.`, 'fill="#5f6368"'),
      text(margin, 262, 13, 'ERR_TIMED_OUT', 'fill="#5f6368"'),
    );
  } else if (shot.kind === 'gateway') {
    parts.push(
      text(
        width / 2,
        48,
        mobile ? 20 : 28,
        '503 Service Temporarily Unavailable',
        'text-anchor="middle" font-weight="700"',
      ),
      `<line x1="10" y1="70" x2="${width - 10}" y2="70" stroke="#999999"/>`,
      text(width / 2, 94, 14, 'nginx', 'text-anchor="middle"'),
    );
  } else {
    const harborline = host.endsWith('.harborline.example.com');
    parts.push(
      `<rect width="${width}" height="64" fill="#10324a"/>`,
      text(margin, 40, 22, harborline ? 'Harborline' : host, 'fill="#ffffff" font-weight="700"'),
      text(width - margin, 40, 14, 'Basket (1)', 'fill="#cfe3f1" text-anchor="end"'),
      text(
        margin,
        118,
        mobile ? 24 : 30,
        path.startsWith('/checkout') ? 'Checkout' : 'Shop',
        'font-weight="700" fill="#10324a"',
      ),
    );
    if (shot.kind === 'app') {
      parts.push(
        box(margin, 148, column, 112, '#fdecec', 'stroke="#e5a3a3"'),
        text(margin + 16, 184, 16, 'Something went wrong', 'font-weight="700" fill="#9b1c1c"'),
        text(
          margin + 16,
          212,
          mobile ? 13 : 15,
          "We couldn't load your order summary.",
          'fill="#9b1c1c"',
        ),
        text(
          margin + 16,
          236,
          mobile ? 13 : 15,
          'Please try again in a few minutes.',
          'fill="#9b1c1c"',
        ),
        // The rest of the page stays a skeleton.
        ...[0, 1, 2].map((i) => box(margin, 290 + i * 62, column - i * 40, 40, '#eef1f4')),
        box(margin, 500, column, 48, '#c9d2da'),
        text(width / 2, 530, 16, 'Place order', 'text-anchor="middle" fill="#ffffff"'),
      );
    } else {
      parts.push(
        ...[0, 1, 2].map((i) => box(margin, 150 + i * 118, column, 100, '#eef1f4')),
        box(margin, 520, column, 48, '#1a7f5a'),
        text(width / 2, 550, 16, 'Continue', 'text-anchor="middle" fill="#ffffff"'),
      );
    }
  }
  const taken = new Date(shot.t).toISOString().replace('T', ' ').slice(0, 19);
  parts.push(text(margin, height - 24, 11, `Demo screenshot · ${taken} UTC`, 'fill="#8a949e"'));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Helvetica, Arial, sans-serif" fill="#1f2933">${parts.join('')}</svg>`;
}

/** The picture as base64 JPEG, which a test run returns in its result; undefined without a canvas. */
export async function screenshotJpeg(shot: Shot): Promise<string | undefined> {
  if (typeof document === 'undefined') return undefined;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(screenshotSvg(shot))}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  canvas.getContext('2d')?.drawImage(image, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
}
