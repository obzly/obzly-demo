// Sample AWS WAF traffic in front of the shop (v1.3.2 data source, v1.3.3 dashboard preset):
// each record is the log's message, with the fields the collector copies from it.
import { type Rng, hex, int, mix, pick, weighted } from '../lib/rng';
import { CLIENT_IPS } from '../world';
import { sortedJson } from './messageFields';

/** WAF records per 10-second slot at traffic 1. */
export const WAF_PER_SLOT = 4;

const ACCOUNT = '111122223333';
const WEB_ACL = `arn:aws:wafv2:eu-west-1:${ACCOUNT}:regional/webacl/harborline-edge/1f0c9a52-7b1e-4c8a-9d55-0a4f3e6b2c11`;
const SOURCE = `${ACCOUNT}-app/harborline-shop/50dc6c495c0c9188`;
const COMMON = 'AWS#AWSManagedRulesCommonRuleSet';
const SQLI = 'AWS#AWSManagedRulesSQLiRuleSet';

interface Block {
  action: string;
  rule: string;
  type: string;
  group?: { id: string; rule: string };
  attack?: { type: string; location: string; data: string[] };
  rateRule?: string;
  labels: string[];
  uri: string;
  method: string;
}

const BLOCKS: readonly (readonly [Block, number])[] = [
  [
    {
      action: 'BLOCK',
      rule: 'AWS-AWSManagedRulesSQLiRuleSet',
      type: 'MANAGED_RULE_GROUP',
      group: { id: SQLI, rule: 'SQLi_QUERYARGUMENTS' },
      attack: { type: 'SQL_INJECTION', location: 'QUERY_STRING', data: ['OR', '1', '=', '1'] },
      labels: ['awswaf:managed:aws:sql-database:SQLi_QueryArguments'],
      uri: '/search',
      method: 'GET',
    },
    22,
  ],
  [
    {
      action: 'BLOCK',
      rule: 'AWS-AWSManagedRulesCommonRuleSet',
      type: 'MANAGED_RULE_GROUP',
      group: { id: COMMON, rule: 'CrossSiteScripting_BODY' },
      attack: { type: 'XSS', location: 'BODY', data: ['<script'] },
      labels: ['awswaf:managed:aws:core-rule-set:CrossSiteScripting_Body'],
      uri: '/account',
      method: 'POST',
    },
    12,
  ],
  [
    {
      action: 'BLOCK',
      rule: 'AWS-AWSManagedRulesCommonRuleSet',
      type: 'MANAGED_RULE_GROUP',
      group: { id: COMMON, rule: 'NoUserAgent_HEADER' },
      labels: ['awswaf:managed:aws:core-rule-set:NoUserAgent_Header'],
      uri: '/.env',
      method: 'GET',
    },
    16,
  ],
  [
    {
      action: 'BLOCK',
      rule: 'login-rate-limit',
      type: 'RATE_BASED',
      rateRule: 'login-rate-limit',
      labels: [],
      uri: '/login',
      method: 'POST',
    },
    28,
  ],
  [
    {
      action: 'BLOCK',
      rule: 'blocked-countries',
      type: 'REGULAR',
      labels: ['awswaf:clientip:geo:region:outside-markets'],
      uri: '/wp-login.php',
      method: 'GET',
    },
    14,
  ],
  [
    {
      action: 'CAPTCHA',
      rule: 'checkout-captcha',
      type: 'REGULAR',
      labels: ['awswaf:managed:captcha:absent'],
      uri: '/checkout',
      method: 'POST',
    },
    8,
  ],
];

/** Addresses that only ever cause trouble, so the top blocked list has leaders. */
const SCANNERS = [
  ['192.0.2.66', 40],
  ['192.0.2.140', 25],
  ['192.0.2.9', 15],
  ['198.51.100.201', 12],
  ['203.0.113.250', 8],
] as const;

const COUNTRIES = [
  ['NL', 34],
  ['DE', 22],
  ['GB', 18],
  ['FR', 10],
  ['BE', 8],
  ['US', 6],
  ['SE', 2],
] as const;

const URIS = [
  ['/', 14],
  ['/products', 22],
  ['/search', 14],
  ['/cart', 10],
  ['/checkout', 6],
  ['/account', 5],
  ['/login', 4],
  ['/static/app.js', 12],
] as const;

const AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
];
const TOOL_AGENTS = ['sqlmap/1.8 (https://sqlmap.org)', 'python-requests/2.32', 'curl/8.9.1'];

/** A TLS fingerprint pair: a few common browsers, and the tools' own. */
const fingerprint = (seed: number) => ({
  ja3: hex(mix(seed, 31), 16) + hex(mix(seed, 37), 16),
  ja4: `t13d1516h2_${hex(mix(seed, 41), 12)}_${hex(mix(seed, 43), 12)}`,
});

export function renderWaf(r: Rng, t: number, stopped: boolean) {
  const block = stopped ? weighted(r, BLOCKS) : undefined;
  const bot = !!block && block.action === 'BLOCK';
  const clientIp = bot && r() < 0.8 ? weighted(r, SCANNERS) : pick(r, CLIENT_IPS);
  const country =
    block?.rule === 'blocked-countries' ? pick(r, ['KP', 'RU', 'CN']) : weighted(r, COUNTRIES);
  const uri = block?.uri ?? weighted(r, URIS);
  const method =
    block?.method ?? (uri === '/checkout' || uri === '/login' ? 'POST' : pick(r, ['GET', 'GET']));
  const host = uri === '/checkout' || uri === '/login' ? 'api' : 'shop';
  const agent = bot ? pick(r, TOOL_AGENTS) : pick(r, AGENTS);
  const { ja3, ja4 } = fingerprint(AGENTS.indexOf(agent) + TOOL_AGENTS.indexOf(agent) * 7 + 9);
  const bodySize = method === 'POST' ? int(r, 80, r() < 0.02 ? 24000 : 2400) : 0;
  // A rule in count mode: what it would have blocked, on some allowed requests.
  const counted = !block && r() < 0.05;
  const version = r() < 0.75 ? 'HTTP/2.0' : 'HTTP/1.1';
  const terminating = block?.group ? { ruleId: block.group.rule, action: block.action } : null;

  const record = {
    timestamp: t,
    formatVersion: 1,
    webaclId: WEB_ACL,
    action: block?.action ?? 'ALLOW',
    terminatingRuleId: block?.rule ?? 'Default_Action',
    terminatingRuleType: block?.type ?? 'REGULAR',
    terminatingRuleMatchDetails: block?.attack
      ? [
          {
            conditionType: block.attack.type,
            location: block.attack.location,
            matchedData: block.attack.data,
          },
        ]
      : [],
    httpSourceName: 'ALB',
    httpSourceId: SOURCE,
    ruleGroupList: [
      {
        ruleGroupId: COMMON,
        terminatingRule: block?.group?.id === COMMON ? terminating : null,
        nonTerminatingMatchingRules: counted
          ? [{ ruleId: 'SizeRestrictions_QUERYSTRING', action: 'COUNT' }]
          : [],
      },
      {
        ruleGroupId: SQLI,
        terminatingRule: block?.group?.id === SQLI ? terminating : null,
        nonTerminatingMatchingRules: [],
      },
    ],
    rateBasedRuleList: block?.rateRule
      ? [{ rateBasedRuleName: block.rateRule, limitKey: 'IP', maxRateAllowed: 100 }]
      : [],
    nonTerminatingMatchingRules:
      !block && r() < 0.02 ? [{ ruleId: 'new-bot-rule', action: 'COUNT' }] : [],
    labels: (block?.labels ?? (counted ? ['awswaf:managed:token:absent'] : [])).map((name) => ({
      name,
    })),
    httpRequest: {
      clientIp,
      country,
      headers: [
        { name: 'host', value: `${host}.harborline.example.com` },
        ...(block?.group?.rule === 'NoUserAgent_HEADER'
          ? []
          : [{ name: 'user-agent', value: agent }]),
      ],
      uri,
      httpVersion: version,
      httpMethod: method,
      requestId: `1-${hex(mix(r() * 1e9, 3), 8)}-${hex(mix(r() * 1e9, 5), 12)}`,
      host: `${host}.harborline.example.com`,
      scheme: 'https',
    },
    ja3Fingerprint: ja3,
    ja4Fingerprint: ja4,
    requestBodySize: bodySize,
    ...(bodySize > 16384 ? { oversizeFields: ['REQUEST_BODY'] } : {}),
  };

  const request = record.httpRequest;
  const fields: Record<string, string> = {
    action: record.action,
    terminatingRuleId: record.terminatingRuleId,
    terminatingRuleType: record.terminatingRuleType,
    webaclId: record.webaclId,
    httpSourceName: record.httpSourceName,
    httpSourceId: record.httpSourceId,
    httpRequest_clientIp: request.clientIp,
    httpRequest_country: request.country,
    httpRequest_httpMethod: request.httpMethod,
    httpRequest_httpVersion: request.httpVersion,
    httpRequest_scheme: request.scheme,
    httpRequest_host: request.host,
    httpRequest_uri: request.uri,
    httpRequest_requestId: request.requestId,
    ja3Fingerprint: record.ja3Fingerprint,
    ja4Fingerprint: record.ja4Fingerprint,
    requestBodySize: String(record.requestBodySize),
    ...(record.oversizeFields ? { oversizeFields: JSON.stringify(record.oversizeFields) } : {}),
  };
  return { message: sortedJson(record, 2), fields, clientIp };
}
