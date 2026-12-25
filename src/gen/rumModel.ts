// What Harborline's visitors do, for Real users (v1.3.7): the two websites'
// pages, how people move between them, how fast each loads, which requests and
// errors they cause. gen/rum.ts turns it into sessions and reports.
import { hashString, hex, mix } from '../lib/rng';
import { deploysFor } from '../world';
import type { Flow } from './traces';

const MINUTE = 60_000;
const DAY = 86_400_000;

export type WebApp = 'shop' | 'help';
export type BrowserFamily = 'chromium' | 'safari' | 'firefox';

export interface RequestModel {
  method: string;
  /** A path on the page's own site, or a full address elsewhere, ids masked. */
  url: string;
  /** Share of the page's views that send it. */
  share: number;
  /** Median time, ms. */
  ms: number;
  /** Own-site requests carry a trace header: the backend request behind it. */
  flow?: Flow;
}

export interface PageModel {
  /** Median LCP on a desktop computer nearby, ms. */
  lcp: number;
  /** The element that is the page's main content. */
  element: string;
  /** Server response, finding, downloading and drawing the main content: shares of LCP. */
  parts: [number, number, number, number];
  /** Median seconds on the page. */
  dwell: number;
  requests: RequestModel[];
  /** Where people go next; '' leaves the site. */
  next: [string, number][];
}

export interface SiteModel {
  host: string;
  /** Kept sessions a minute at average traffic. */
  perMinute: number;
  start: [string, number][];
  pages: Record<string, PageModel>;
}

const API = 'https://api.harborline.example.com';
const IMAGE: PageModel['parts'] = [0.17, 0.2, 0.45, 0.18];
const TEXT: PageModel['parts'] = [0.32, 0.06, 0, 0.62];

export const MODELS: Record<WebApp, SiteModel> = {
  shop: {
    host: 'www.harborline.example.com',
    perMinute: 4,
    start: [
      ['/products/{id}', 34],
      ['/', 34],
      ['/products', 14],
      ['/search', 10],
      ['/login', 5],
      ['/cart', 3],
    ],
    pages: {
      '/': {
        lcp: 1_300,
        element: 'img.hero__image',
        parts: IMAGE,
        dwell: 14,
        requests: [{ method: 'GET', url: `${API}/recommendations`, share: 0.8, ms: 190 }],
        next: [
          ['/products', 30],
          ['/products/{id}', 22],
          ['/search', 18],
          ['/login', 5],
          ['', 25],
        ],
      },
      '/products': {
        lcp: 1_550,
        element: 'img.product-card__image',
        parts: IMAGE,
        dwell: 20,
        requests: [{ method: 'GET', url: `${API}/products/filters`, share: 0.7, ms: 140 }],
        next: [
          ['/products/{id}', 52],
          ['/products', 9],
          ['/search', 11],
          ['', 28],
        ],
      },
      '/products/{id}': {
        lcp: 1_950,
        element: 'img.product-gallery__main',
        parts: IMAGE,
        dwell: 36,
        requests: [
          { method: 'GET', url: `${API}/products/{id}/stock`, share: 0.95, ms: 120 },
          { method: 'POST', url: '/cart/items', share: 0.2, ms: 210, flow: 'addToCart' },
        ],
        next: [
          ['/products/{id}', 27],
          ['/cart', 20],
          ['/products', 13],
          ['/search', 8],
          ['', 32],
        ],
      },
      '/search': {
        lcp: 1_700,
        element: 'img.product-card__image',
        parts: [0.3, 0.16, 0.36, 0.18],
        dwell: 18,
        requests: [{ method: 'GET', url: '/search', share: 0.45, ms: 260, flow: 'search' }],
        next: [
          ['/products/{id}', 52],
          ['/search', 10],
          ['/products', 8],
          ['', 30],
        ],
      },
      '/cart': {
        lcp: 1_050,
        element: 'h1.cart__title',
        parts: TEXT,
        dwell: 24,
        requests: [{ method: 'GET', url: `${API}/cart/shipping-estimate`, share: 0.85, ms: 240 }],
        next: [
          ['/checkout', 47],
          ['/products/{id}', 16],
          ['/products', 8],
          ['', 29],
        ],
      },
      '/checkout': {
        lcp: 1_450,
        element: 'section.order-summary',
        parts: [0.24, 0.3, 0, 0.46],
        dwell: 70,
        requests: [
          { method: 'GET', url: `${API}/checkout/quote`, share: 1, ms: 310 },
          { method: 'POST', url: '/checkout', share: 0.72, ms: 780, flow: 'checkout' },
        ],
        // After a placed order the confirmation always follows (gen/rum.ts).
        next: [
          ['/cart', 14],
          ['', 86],
        ],
      },
      '/checkout/confirmation': {
        lcp: 900,
        element: 'h1.confirmation__title',
        parts: TEXT,
        dwell: 18,
        requests: [],
        next: [
          ['/', 8],
          ['/account/orders', 10],
          ['', 82],
        ],
      },
      '/login': {
        lcp: 850,
        element: 'h1.login__title',
        parts: TEXT,
        dwell: 21,
        requests: [{ method: 'POST', url: '/login', share: 0.85, ms: 240, flow: 'login' }],
        next: [
          ['/account', 58],
          ['/', 14],
          ['/cart', 12],
          ['', 16],
        ],
      },
      '/account': {
        lcp: 1_150,
        element: 'h1.account__title',
        parts: TEXT,
        dwell: 17,
        requests: [{ method: 'GET', url: `${API}/account/profile`, share: 1, ms: 130 }],
        next: [
          ['/account/orders', 42],
          ['/', 14],
          ['', 44],
        ],
      },
      '/account/orders': {
        lcp: 1_300,
        element: 'table.orders',
        parts: [0.26, 0.34, 0, 0.4],
        dwell: 23,
        requests: [{ method: 'GET', url: `${API}/orders`, share: 1, ms: 280 }],
        next: [
          ['/products', 10],
          ['/account', 9],
          ['', 81],
        ],
      },
    },
  },
  help: {
    host: 'help.harborline.example.com',
    perMinute: 0.3,
    start: [
      ['/articles/delivery-times', 32],
      ['/articles/returns', 28],
      ['/', 24],
      ['/articles/size-guide', 16],
    ],
    pages: Object.fromEntries(
      [
        ['/', 820, 12],
        ['/articles/delivery-times', 760, 41],
        ['/articles/returns', 780, 55],
        ['/articles/size-guide', 1_420, 38],
        ['/contact', 700, 64],
      ].map(([path, lcp, dwell]) => [
        path,
        {
          lcp: lcp as number,
          element: path === '/articles/size-guide' ? 'img.size-chart' : 'h1.article__title',
          parts: path === '/articles/size-guide' ? IMAGE : TEXT,
          dwell: dwell as number,
          requests:
            path === '/contact'
              ? [{ method: 'POST', url: `${API}/support/messages`, share: 0.6, ms: 340 }]
              : path === '/'
                ? [{ method: 'GET', url: '/search-index.json', share: 0.7, ms: 90 }]
                : [],
          next:
            path === '/'
              ? [
                  ['/articles/returns', 24],
                  ['/articles/delivery-times', 24],
                  ['/articles/size-guide', 12],
                  ['/contact', 10],
                  ['', 30],
                ]
              : [
                  ['/', 10],
                  ['/contact', 14],
                  ['', 76],
                ],
        } satisfies PageModel,
      ]),
    ),
  },
};

// --- visitors ------------------------------------------------------------------

type Browser = [name: string, version: string, family: BrowserFamily];

const CHROME: Browser = ['Chrome', '160', 'chromium'];
const EDGE: Browser = ['Edge', '160', 'chromium'];
const FIREFOX: Browser = ['Firefox', '152', 'firefox'];
const SAFARI: Browser = ['Safari', '27', 'safari'];
const SAFARI_26: Browser = ['Safari', '26', 'safari'];

export const DEVICES: [string, number][] = [
  ['Mobile', 52],
  ['Desktop', 43],
  ['Tablet', 5],
];
/** How much slower pages show on it. */
export const DEVICE_FACTOR: Record<string, number> = { Mobile: 1.35, Desktop: 1, Tablet: 1.15 };

export const BROWSERS: Record<string, [Browser, number][]> = {
  Mobile: [
    [SAFARI, 31],
    [SAFARI_26, 15],
    [CHROME, 43],
    [['Samsung Internet', '31', 'chromium'], 8],
    [FIREFOX, 3],
  ],
  Desktop: [
    [CHROME, 57],
    [EDGE, 17],
    [SAFARI, 14],
    [FIREFOX, 12],
  ],
  Tablet: [
    [SAFARI, 74],
    [CHROME, 26],
  ],
};

/** Country (as on Web analytics), share and how much slower pages arrive there. */
export const COUNTRIES: [[string | null, number], number][] = [
  [['IE', 0.94], 19],
  [['GB', 0.97], 17],
  [['DE', 1], 14],
  [['FR', 1], 10],
  [['NL', 0.96], 8],
  [['ES', 1.08], 7],
  [['US', 1.34], 6],
  [['IT', 1.08], 5],
  [['SE', 1.06], 4],
  [['BE', 0.98], 3],
  [['PL', 1.12], 3],
  [['PT', 1.12], 2],
  [[null, 1.05], 2],
];

// --- releases --------------------------------------------------------------------

export interface Release {
  /** Its data-release value. */
  name: string;
  since: number;
  /** Pages load this much slower (or faster) than usual with it. */
  factor: number;
  /** A mistake it shipped with, fixed by the next one. */
  bug?: ErrorModel;
}

const releasesOfDay = new Map<number, Release[]>();

function shopReleases(day: number): Release[] {
  const known = releasesOfDay.get(day);
  if (known) return known;
  const releases = deploysFor('storefront', day * DAY, (day + 1) * DAY - 1).map(({ time }, i) => {
    const seed = mix(hashString('rum release'), time);
    const name = new Date(time).toISOString().slice(0, 10).replace(/-/g, '.');
    return {
      name: i ? `${name}-${i + 1}` : name,
      since: time,
      factor: seed % 5 === 0 ? 1.3 : 0.94 + (seed % 13) / 100,
      bug: i === 0 && mix(day, 0xb06) % 4 !== 0 ? bugOf(day) : undefined,
    };
  });
  if (releasesOfDay.size > 400) releasesOfDay.clear();
  releasesOfDay.set(day, releases);
  return releases;
}

const FIRST: Release = { name: '2026.01.05', since: 0, factor: 1 };

/** The release a website runs at t: the shop's follow the storefront's deploys. */
export function releaseAt(app: WebApp, t: number): Release {
  const day = Math.floor(t / DAY);
  if (app === 'help') {
    const minor = Math.floor(day / 9);
    return { name: `3.${minor % 100}.0`, since: minor * 9 * DAY, factor: 1 };
  }
  for (let back = 0; back < 14; back++) {
    const releases = shopReleases(day - back);
    for (let i = releases.length - 1; i >= 0; i--) if (releases[i].since <= t) return releases[i];
  }
  return FIRST;
}

// --- errors ----------------------------------------------------------------------

export interface ErrorModel {
  name: string;
  /** Each browser family words the same mistake in its own way. */
  message: Record<BrowserFamily, string>;
  /** Function, script and position of the stack's lines, innermost first. */
  frames: [string, string, string][];
  /** The deploy that brought it, if one did. */
  since?: number;
}

const same = (message: string): ErrorModel['message'] => ({
  chromium: message,
  safari: message,
  firefox: message,
});

/** The quote's 503 leaves the summary without a total: the browser monitors see it too. */
export const QUOTE_ERROR: ErrorModel = {
  name: 'TypeError',
  message: {
    chromium: "Cannot read properties of undefined (reading 'total')",
    safari: "undefined is not an object (evaluating 'quote.total')",
    firefox: `can't access property "total", quote is undefined`,
  },
  frames: [
    ['renderSummary', 'checkout.js', '2:18840'],
    ['refreshQuote', 'checkout.js', '2:19377'],
  ],
};
export const ORDER_ERROR: ErrorModel = {
  name: 'PaymentError',
  message: same("We couldn't confirm the payment"),
  frames: [
    ['placeOrder', 'checkout.js', '2:24116'],
    ['onSubmit', 'checkout.js', '2:25503'],
  ],
};
export const NETWORK_ERROR: ErrorModel = {
  name: 'TypeError',
  message: {
    chromium: 'Failed to fetch',
    safari: 'Load failed',
    firefox: 'NetworkError when attempting to fetch resource.',
  },
  frames: [['request', 'app.js', '1:40982']],
};
/** A tab opened before a deploy asks for a script the deploy removed. */
export const CHUNK_ERROR: ErrorModel = {
  name: 'ChunkLoadError',
  message: same('Loading chunk product-gallery failed.'),
  frames: [
    ['loadChunk', 'runtime.js', '1:2210'],
    ['openGallery', 'product.js', '3:9124'],
  ],
};
export const RESIZE_ERROR: ErrorModel = {
  name: 'Error',
  message: same('ResizeObserver loop completed with undelivered notifications.'),
  frames: [],
};

const PROPERTIES = [
  'swatch',
  'variants',
  'price',
  'images',
  'badge',
  'stock',
  'sizes',
  'rating',
  'discount',
  'delivery',
  'brand',
  'video',
];

function bugOf(day: number): ErrorModel {
  const at = day % (2 * PROPERTIES.length);
  const property = PROPERTIES[at % PROPERTIES.length] + (at < PROPERTIES.length ? '' : 'Label');
  return {
    name: 'TypeError',
    message: {
      chromium: `Cannot read properties of null (reading '${property}')`,
      safari: `null is not an object (evaluating 'option.${property}')`,
      firefox: `can't access property "${property}", option is null`,
    },
    frames: [
      ['updateOptions', 'product.js', `3:${11_000 + (mix(day) % 9_000)}`],
      ['onSelect', 'product.js', '3:21840'],
    ],
    since: deploysFor('storefront', day * DAY, (day + 1) * DAY - 1)[0]?.time,
  };
}

export const errorGroup = (app: WebApp, name: string, message: string): string =>
  hex(hashString(`${app}\n${name}\n${message}`), 16);

export function stackOf(app: WebApp, error: ErrorModel, family: BrowserFamily): string | null {
  if (!error.frames.length) return null;
  const at = (file: string, position: string) =>
    `https://${MODELS[app].host}/assets/${file}:${position}`;
  if (family !== 'chromium')
    return error.frames.map(([fn, file, pos]) => `${fn}@${at(file, pos)}`).join('\n');
  return [
    `${error.name}: ${error.message.chromium}`,
    ...error.frames.map(([fn, file, pos]) => `    at ${fn} (${at(file, pos)})`),
  ].join('\n');
}

/** Visitors with an old tab hit the removed script for this long after a deploy. */
export const STALE_TABS = 40 * MINUTE;
