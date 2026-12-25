import { beforeEach, describe, expect, it } from 'vitest';

import type { SettingsChannel, SettingsSync } from '../../entity/alerting';
import type { ApiKey } from '../../entity/api-keys';
import type { GetAuditLogsResponse } from '../../entity/audit-logs';
import type { GetMembersResponse } from '../../entity/projects';
import type {
  AccessToken,
  CreateAccessTokenResponse,
  InviteUserResponse,
  ListUsersResponse,
  OAuthConnectedApp,
  SSOConnector,
  SignInResponse,
  UserProfile,
} from '../../entity/users';
import { DemoError } from '../router';
import { MCP_AUDIT_SINCE } from '../seed/mcpActivity';
import { PERSON } from '../seed/people';
import {
  hasSession,
  isFreshSignIn,
  isSignedOut,
  resetSession,
  startSession,
} from '../seed/session';
import { DEMO_SITE_ID } from '../seed/site';
import { resetDemo } from '../store';
import { DEMO_USER_ID, PROJECT_ID, STAGING_PROJECT_ID } from '../world';
import { register } from './admin';
import { call, routerWith } from './admin.testkit';
import { register as alerting } from './alerting';
import { register as bootstrap } from './bootstrap';

const router = routerWith(bootstrap, register);

const rejects = async (promise: Promise<unknown>, status: number) => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DemoError);
  expect((error as DemoError).status).toBe(status);
};

describe('demo admin area', () => {
  beforeEach(() => resetDemo());

  it('lists, searches and pages users', async () => {
    const all = await call<ListUsersResponse>(router, 'GET', '/users?limit=50');
    expect(all.total).toBe(9);
    expect(all.users.every((u) => u.email.endsWith('@harborline.example.com'))).toBe(true);
    expect(all.users.find((u) => u.id === PERSON.grace.id)?.lastLoginAt).toBeNull();
    const page = await call<ListUsersResponse>(router, 'GET', '/users?limit=3&offset=3');
    expect(page.users).toHaveLength(3);
    const found = await call<ListUsersResponse>(router, 'GET', '/users?query=marcus');
    expect(found.users.map((u) => u.name)).toEqual(['Marcus Webb']);
    // /users/me stays bootstrap's.
    const me = await call<UserProfile>(router, 'GET', '/users/me');
    expect(me.id).toBe(DEMO_USER_ID);
  });

  it('manages users and records it in the audit log', async () => {
    const id = PERSON.sofia.id;
    await call(router, 'PUT', `/users/${id}/role`, { role: 'ADMIN' });
    await call(router, 'POST', `/users/${id}/deactivate`);
    const sofia = await call<UserProfile>(router, 'GET', `/users/${id}`);
    expect(sofia.role).toBe('ADMIN');
    expect(sofia.isActive).toBe(false);
    await rejects(call(router, 'POST', `/users/${DEMO_USER_ID}/deactivate`), 400);

    const invite = await call<InviteUserResponse>(router, 'POST', '/users/invite', {
      email: 'new.hire@harborline.example.com',
      intendedProjectId: PROJECT_ID,
      intendedProjectRole: 'PROJECT_VIEWER',
    });
    expect(invite.inviteToken).toMatch(/^obz_demo_invite_/);
    await rejects(
      call(router, 'POST', '/users/invite', { email: 'new.hire@harborline.example.com' }),
      409,
    );

    const log = await call<GetAuditLogsResponse>(router, 'GET', '/audit-logs/global?limit=5');
    expect(log.auditLogs[0].message).toBe('User invited: new.hire@harborline.example.com');
    expect(log.auditLogs[0].userName).toBe('Alex Rivera');
    const filtered = await call<GetAuditLogsResponse>(
      router,
      'GET',
      '/audit-logs/global?action=deactivated&user=alex',
    );
    expect(filtered.auditLogs.map((l) => l.message)).toContain(
      'User deactivated: sofia.lindqvist@harborline.example.com',
    );
    const mine = await call<GetAuditLogsResponse>(
      router,
      'GET',
      `/audit-logs/users/${PERSON.marcus.id}`,
    );
    expect(mine.total).toBeGreaterThan(0);
    expect(mine.auditLogs.every((l) => l.userId === PERSON.marcus.id)).toBe(true);
  });

  it('project members: add, invite, change role, transfer ownership', async () => {
    const members = await call<GetMembersResponse>(
      router,
      'GET',
      `/projects/memberships/${PROJECT_ID}/members`,
    );
    expect(members.members.find((m) => m.userId === DEMO_USER_ID)?.role).toBe('OWNER');
    const added = await call<{ status: string }>(
      router,
      'POST',
      `/projects/memberships/${PROJECT_ID}/members`,
      { email: 'ben.carter@harborline.example.com', role: 'PROJECT_VIEWER' },
    );
    expect(added.status).toBe('ADDED');
    const invited = await call<{ status: string; inviteToken: string }>(
      router,
      'POST',
      `/projects/memberships/${PROJECT_ID}/members`,
      { email: 'someone@example.com', role: 'PROJECT_MEMBER' },
    );
    expect(invited.status).toBe('INVITED');
    await call(
      router,
      'PUT',
      `/projects/memberships/${PROJECT_ID}/members/${PERSON.tomas.id}/role`,
      {
        role: 'PROJECT_MEMBER',
      },
    );
    await rejects(
      call(router, 'DELETE', `/projects/memberships/${PROJECT_ID}/members/${DEMO_USER_ID}`),
      400,
    );
    await call(router, 'POST', `/projects/memberships/${PROJECT_ID}/transfer-ownership`, {
      newOwnerEmail: PERSON.priya.email,
    });
    const after = await call<GetMembersResponse>(
      router,
      'GET',
      `/projects/memberships/${PROJECT_ID}/members`,
    );
    expect(after.members.find((m) => m.userId === PERSON.priya.id)?.role).toBe('OWNER');
    expect(after.members.find((m) => m.userId === DEMO_USER_ID)?.role).toBe('PROJECT_ADMIN');
    expect(after.members).toHaveLength(members.members.length + 2);

    const audit = await call<GetAuditLogsResponse>(
      router,
      'GET',
      `/projects/${PROJECT_ID}/audit-logs?limit=3`,
    );
    expect(audit.auditLogs[0].message).toBe(
      `Project ownership transferred to: ${PERSON.priya.email}`,
    );
    expect(audit.auditLogs[0].projectName).toBe('Harborline Shop');
  });

  it('API keys show the token once and verify by it', async () => {
    const created = await call<ApiKey>(router, 'POST', `/projects/api-keys/${PROJECT_ID}`, {
      name: 'test key',
    });
    expect(created.token).toMatch(/^obz_demo_[0-9a-f]{32}$/);
    const verify = await call<{ isValid: boolean }>(
      router,
      'POST',
      `/projects/api-keys/${PROJECT_ID}/verify`,
      { token: created.token },
    );
    expect(verify.isValid).toBe(true);
    const list = await call<{ apiKeys: ApiKey[] }>(
      router,
      'GET',
      `/projects/api-keys/${PROJECT_ID}`,
    );
    expect(list.apiKeys.every((k) => k.token === undefined)).toBe(true);
    await call(router, 'PUT', `/projects/api-keys/${PROJECT_ID}/${created.id}`, {
      status: 'DISABLED',
    });
    const bulk = await call<{ deletedCount: number }>(
      router,
      'POST',
      `/projects/api-keys/${PROJECT_ID}/bulk-delete`,
      { apiKeyIds: [created.id] },
    );
    expect(bulk.deletedCount).toBe(1);
  });

  it('signs in with any credentials, then any 6-digit code', async () => {
    const signIn = { email: 'alex.rivera@harborline.example.com', password: 'Xk3m9qrt7wze-42' };
    const first = await call<SignInResponse>(router, 'POST', '/users/signin', signIn);
    expect(first).toMatchObject({ mfaRequired: true });
    expect(first.token).toBeUndefined();
    expect(first.mfaToken).toBeTruthy();

    const body = (code: string) => ({ mfaToken: first.mfaToken, code });
    await rejects(call(router, 'POST', '/users/mfa/login-verify', body('12345')), 400);
    const verified = await call<SignInResponse>(
      router,
      'POST',
      '/users/mfa/login-verify',
      body('482913'),
    );
    expect(verified).toMatchObject({ userId: DEMO_USER_ID });
    expect(verified.token).toBeTruthy();

    // MFA is required for every account: after an admin reset, sign-in sets it up
    // (login-setup, then login-enable) instead of handing out a token.
    await call(router, 'POST', `/users/${DEMO_USER_ID}/reset-mfa`);
    const setup = await call<SignInResponse>(router, 'POST', '/users/signin', signIn);
    expect(setup).toMatchObject({ mfaSetupRequired: true });
    expect(setup.token).toBeUndefined();
    expect(
      await call(router, 'POST', '/users/mfa/login-setup', { mfaToken: setup.mfaToken }),
    ).toMatchObject({ secret: expect.any(String) });
    const enabled = await call<SignInResponse>(router, 'POST', '/users/mfa/login-enable', {
      mfaToken: setup.mfaToken,
      code: '301744',
    });
    expect(enabled.token).toBeTruthy();
    expect(await call(router, 'GET', '/users/mfa/status')).toMatchObject({
      enabled: true,
      required: true,
    });
    expect(await call(router, 'POST', '/users/signin', signIn)).toMatchObject({
      mfaRequired: true,
    });
  });

  it('drops the retired MFA-for-everyone switch from user settings', async () => {
    const saved = await call<Record<string, unknown>>(router, 'PUT', '/users/settings', {
      isAllowMemberInvitations: false,
      isMfaRequiredForEveryone: false,
    });
    expect(saved).not.toHaveProperty('isMfaRequiredForEveryone');
    const settings = await call<Record<string, unknown>>(router, 'GET', '/users/settings');
    expect(settings).toMatchObject({ isAllowMemberInvitations: false });
    expect(settings).not.toHaveProperty('isMfaRequiredForEveryone');
  });

  it('access tokens, connected apps, MFA and SSO', async () => {
    const created = await call<CreateAccessTokenResponse>(router, 'POST', '/access-tokens', {
      name: 'cli',
      expiresInDays: 30,
      mfaCode: '123456',
    });
    expect(created.token).toMatch(/^obz_demo_pat_/);
    const tokens = await call<{ accessTokens: AccessToken[] }>(router, 'GET', '/access-tokens');
    expect(tokens.accessTokens).toHaveLength(4);
    for (const t of tokens.accessTokens)
      expect(Date.parse(t.expiresAt)).toBeGreaterThan(Date.now());
    await call(router, 'DELETE', `/access-tokens/${created.accessToken.id}`);

    const apps = await call<{ apps: OAuthConnectedApp[] }>(router, 'GET', '/oauth/connected-apps');
    expect(apps.apps.map((a) => a.clientName)).toContain('Claude Desktop (MCP)');

    // MFA can't be turned off: the route stays, refused like the Site's.
    await expect(
      call(router, 'POST', '/users/mfa/disable', { code: '123456' }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("can't be turned off"),
    });
    expect(await call(router, 'GET', '/users/mfa/status')).toMatchObject({
      enabled: true,
      required: true,
    });
    await call(router, 'POST', `/users/${DEMO_USER_ID}/reset-mfa`);
    const me = await call<UserProfile>(router, 'GET', `/users/${DEMO_USER_ID}`);
    expect(me.mfaEnabled).toBe(false);
    // bootstrap's /users/me and /users/mfa/status follow the same record.
    expect((await call<UserProfile>(router, 'GET', '/users/me')).mfaEnabled).toBe(false);
    expect(await call(router, 'GET', '/users/mfa/status')).toMatchObject({ enabled: false });
    await call(router, 'POST', '/users/mfa/enable', { code: '654321' });
    expect(await call(router, 'GET', '/users/mfa/status')).toMatchObject({ enabled: true });

    const connectors = await call<{ connectors: SSOConnector[] }>(router, 'GET', '/sso/connectors');
    expect(connectors.connectors[0].issuerUrl).toBe('https://id.harborline.example.com');
    const created2 = await call<SSOConnector>(router, 'POST', '/sso/connectors', {
      name: 'Contoso ID',
      providerType: 'entra_id',
      issuerUrl: 'https://login.example.com/contoso',
      clientId: 'abc',
      clientSecret: 'x',
      scopes: '',
      groupsClaim: '',
      requireVerifiedEmail: true,
      trustIdpMfa: false,
      buttonLabel: '',
      enabled: false,
    });
    expect(created2.hasClientSecret).toBe(true);
    expect(JSON.stringify(created2)).not.toContain('clientSecret');
    await rejects(call(router, 'POST', '/auth/sso/callback', {}), 403);
  });

  it('SSO connectors: provider MFA trust as mfaTrust, or the legacy trustIdpMfa', async () => {
    const [seeded] = (await call<{ connectors: SSOConnector[] }>(router, 'GET', '/sso/connectors'))
      .connectors;
    expect(seeded).toMatchObject({ mfaTrust: 'amr', trustIdpMfa: true });
    const request = {
      name: 'Fabrikam SSO',
      providerType: 'okta',
      issuerUrl: 'https://fabrikam.example.com',
      clientId: 'abc',
      clientSecret: 'x',
      scopes: '',
      groupsClaim: '',
      requireVerifiedEmail: true,
      buttonLabel: '',
      enabled: true,
    };
    const create = (extra: object) =>
      call<SSOConnector>(router, 'POST', '/sso/connectors', { ...request, ...extra });
    // Neither sent: off.
    expect(await create({})).toMatchObject({ mfaTrust: 'off', trustIdpMfa: false });
    // Legacy true on create: amr; mfaTrust wins over it.
    expect(await create({ trustIdpMfa: true })).toMatchObject({ mfaTrust: 'amr' });
    const always = await create({ mfaTrust: 'always', trustIdpMfa: false });
    expect(always).toMatchObject({ mfaTrust: 'always', trustIdpMfa: true });
    await expect(create({ mfaTrust: 'sometimes' })).rejects.toMatchObject({
      status: 400,
      message: 'invalid mfaTrust: must be "off", "amr" or "always"',
    });

    const update = (extra: object) =>
      call<SSOConnector>(router, 'PUT', `/sso/connectors/${always.id}`, { ...request, ...extra });
    // Neither sent keeps it; a legacy true keeps always; false turns it off; then true is amr.
    expect(await update({})).toMatchObject({ mfaTrust: 'always' });
    expect(await update({ trustIdpMfa: true })).toMatchObject({ mfaTrust: 'always' });
    expect(await update({ trustIdpMfa: false })).toMatchObject({
      mfaTrust: 'off',
      trustIdpMfa: false,
    });
    expect(await update({ trustIdpMfa: true })).toMatchObject({ mfaTrust: 'amr' });
    expect(await update({ mfaTrust: 'always' })).toMatchObject({ mfaTrust: 'always' });
    await rejects(update({ mfaTrust: 'ALWAYS' }), 400);
    expect((await update({})).mfaTrust).toBe('always');

    const log = await call<GetAuditLogsResponse>(router, 'GET', '/audit-logs/global?limit=20');
    expect(log.auditLogs.map((l) => l.message)).toContain(
      'SSO connector Fabrikam SSO: provider MFA trust changed from amr to always',
    );
  });
});

// v1.2.5 shapes, kept local so the tests also type check against v1.2.4's frontend.
interface Scope {
  sites: string[];
  projects: string[];
  toolsets: string[];
}
interface Activity {
  calls: number;
  failed: number;
  lastCallAt?: string | null;
}
interface Token {
  id: string;
  name: string;
  scopes: string[];
  lastUsedAt?: string | null;
  scope: Scope;
  activity?: Activity | null;
}
interface TokenList {
  accessTokens: Token[];
  writeAvailable: boolean;
  toolsets: { name: string; title: string; description: string }[];
  activityDays: number;
}
interface Call {
  createdAt: string;
  kind: string;
  name: string;
  site?: string;
  project?: string;
  outcome: string;
  status?: number;
}
interface Key {
  id: string;
  name: string;
  scopes: string[];
  token?: string;
}
interface AuditPage {
  auditLogs: { message: string; tokenId?: string | null; category?: string | null }[];
  total: number;
}

describe('demo v1.2.5: MCP token scope and activity, API key scopes, sessions', () => {
  beforeEach(() => {
    resetDemo();
    resetSession();
  });

  it('lists tokens with their scope, 30-day activity and the toolsets', async () => {
    const list = await call<TokenList>(router, 'GET', '/access-tokens');
    expect(list.activityDays).toBe(30);
    expect(list.toolsets.map((t) => t.name)).toEqual([
      'core',
      'dashboards',
      'correlation',
      'synthetics',
      'inventory',
      'cost',
      'posture',
      'ai_usage',
      'web_analytics',
      'rum',
      'write',
    ]);
    const byName = Object.fromEntries(list.accessTokens.map((t) => [t.name, t]));
    expect(byName['Claude Code MCP (laptop)'].scope).toEqual({
      sites: [],
      projects: [PROJECT_ID],
      toolsets: ['core', 'dashboards', 'correlation'],
    });
    // From before toolsets existed: every tool.
    expect(byName['Runbook automation'].scope.toolsets).toEqual(['all']);
    expect(byName['Cursor (cloud cost review)'].scope.sites).toEqual([DEMO_SITE_ID]);
    const activity = byName['Claude Code MCP (laptop)'].activity;
    expect(activity?.calls).toBeGreaterThan(20);
    expect(activity?.failed).toBeLessThan(activity?.calls ?? 0);
    expect(Date.parse(activity?.lastCallAt ?? '')).toBeLessThanOrEqual(Date.now());
    // Last used follows the newest call.
    expect(byName['Claude Code MCP (laptop)'].lastUsedAt).not.toBeNull();

    const apps = await call<{
      apps: (OAuthConnectedApp & { scope?: Scope; activity?: Activity })[];
    }>(router, 'GET', '/oauth/connected-apps');
    const bot = apps.apps.find((a) => a.clientName === 'Harborline ops bot');
    expect(bot?.scope?.toolsets).toEqual(['core', 'synthetics', 'inventory']);
    expect(bot?.activity?.calls).toBeGreaterThan(0);
  });

  it("lists a token's newest 50 calls, newest first, inside its scope or refused", async () => {
    const [token] = (await call<TokenList>(router, 'GET', '/access-tokens')).accessTokens.filter(
      (t) => t.name === 'Claude Code MCP (laptop)',
    );
    const { calls } = await call<{ calls: Call[] }>(
      router,
      'GET',
      `/access-tokens/${token.id}/activity`,
    );
    expect(calls).toHaveLength(50);
    const times = calls.map((c) => Date.parse(c.createdAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    for (const c of calls) {
      expect(['tool', 'resource']).toContain(c.kind);
      expect(c.site).toBe(DEMO_SITE_ID);
      if (c.project === STAGING_PROJECT_ID) expect(c.outcome).toBe('refused');
    }
    expect(await call(router, 'GET', '/access-tokens/no-such-token/activity')).toEqual({
      calls: [],
    });
  });

  it('creates and edits a token scope with the MFA code; write needs write access', async () => {
    const body = { name: 'Grafana MCP', expiresInDays: 90 };
    await expect(call(router, 'POST', '/access-tokens', body)).rejects.toMatchObject({
      status: 400,
      message: 'MFA code required to create an access token',
    });
    await rejects(call(router, 'POST', '/access-tokens', { ...body, mfaCode: '12' }), 400);
    await expect(
      call(router, 'POST', '/access-tokens', { ...body, mfaCode: '123456', toolsets: ['bogus'] }),
    ).rejects.toMatchObject({ message: 'invalid token scope: unknown toolset "bogus"' });
    await expect(
      call(router, 'POST', '/access-tokens', { ...body, mfaCode: '123456', toolsets: ['write'] }),
    ).rejects.toMatchObject({ message: expect.stringContaining('need write access') });
    const created = await call<{ accessToken: Token }>(router, 'POST', '/access-tokens', {
      ...body,
      mfaCode: '123456',
      sites: [DEMO_SITE_ID],
      projects: [PROJECT_ID],
      toolsets: ['dashboards'],
    });
    expect(created.accessToken.scope).toEqual({
      sites: [DEMO_SITE_ID],
      projects: [PROJECT_ID],
      toolsets: ['core', 'dashboards'],
    });

    const id = created.accessToken.id;
    await rejects(call(router, 'PATCH', `/access-tokens/${id}`, { toolsets: [] }), 400);
    await rejects(
      call(router, 'PATCH', `/access-tokens/${id}`, { mfaCode: '123456', projects: ['shop'] }),
      400,
    );
    await rejects(
      call(router, 'PATCH', `/access-tokens/${id}`, { mfaCode: '123456', toolsets: ['write'] }),
      400,
    );
    const edited = await call<Token>(router, 'PATCH', `/access-tokens/${id}`, {
      mfaCode: '123456',
      sites: [],
      projects: [],
      toolsets: ['cost', 'posture'],
    });
    expect(edited.scope).toEqual({
      sites: [],
      projects: [],
      toolsets: ['core', 'cost', 'posture'],
    });
    await rejects(
      call(router, 'PATCH', '/access-tokens/no-such-token', { mfaCode: '123456' }),
      404,
    );
    // A write token keeps its write toolset when edited.
    const runbooks = (await call<TokenList>(router, 'GET', '/access-tokens')).accessTokens.find(
      (t) => t.name === 'Runbook automation',
    );
    const kept = await call<Token>(router, 'PATCH', `/access-tokens/${runbooks?.id}`, {
      mfaCode: '123456',
      toolsets: ['write', 'dashboards'],
    });
    expect(kept.scope.toolsets).toEqual(['core', 'dashboards', 'write']);

    // Newest first: the runbook token's change, then this one's.
    const log = await call<AuditPage>(router, 'GET', '/audit-logs/global?limit=5');
    expect(log.auditLogs[1].message).toMatch(
      /^Access token scope changed: Grafana MCP \(obz_demo_pat_\w+\.\.\.\), all sites, all projects, toolsets core, cost, posture$/,
    );
  });

  it('keeps MCP activity in the audit log: "Only MCP activity" and one token', async () => {
    const all = await call<AuditPage>(router, 'GET', '/audit-logs/global?limit=1000');
    const mcp = await call<AuditPage>(router, 'GET', '/audit-logs/global?category=mcp&limit=1000');
    expect(mcp.total).toBeGreaterThan(100);
    expect(mcp.total).toBeLessThan(all.total);
    expect(mcp.auditLogs.every((l) => l.category === 'mcp' && l.tokenId)).toBe(true);
    expect(mcp.auditLogs[0].message).toMatch(
      /^MCP (tool|resource) \w[\w-]* by (access token|OAuth app) ".+" \(.+\): site "harborline-eu", .*arguments sha256:[0-9a-f]{16}; (ok, \d+ bytes returned|failed \(status \d+\)|refused \(outside the token's scope\))$/,
    );
    expect(all.auditLogs.some((l) => l.category === null)).toBe(true);
    const oldest = Date.parse(
      (
        await call<{ auditLogs: { createdAt: string }[] }>(
          router,
          'GET',
          '/audit-logs/global?category=mcp&sortOrder=asc&limit=1',
        )
      ).auditLogs[0].createdAt,
    );
    expect(oldest).toBeGreaterThanOrEqual(Date.now() - MCP_AUDIT_SINCE - 60_000);

    const one = await call<AuditPage>(
      router,
      'GET',
      '/audit-logs/global?category=mcp&tokenId=oauth-ops-bot&limit=1000',
    );
    expect(one.total).toBeGreaterThan(0);
    expect(one.auditLogs.every((l) => l.tokenId === 'oauth-ops-bot')).toBe(true);
    await rejects(call(router, 'GET', '/audit-logs/global?tokenId=nope'), 400);
    // MCP calls carry no project.
    const project = await call<AuditPage>(router, 'GET', `/projects/${PROJECT_ID}/audit-logs`);
    expect(project.auditLogs.some((l) => l.message.startsWith('MCP '))).toBe(false);
  });

  it('API keys: ingest always, opt-in cloud and read, changes audited', async () => {
    const list = await call<{ apiKeys: Key[] }>(router, 'GET', `/projects/api-keys/${PROJECT_ID}`);
    const byName = Object.fromEntries(list.apiKeys.map((k) => [k.name, k.scopes]));
    expect(byName['otel-collector (harborline-prod)']).toEqual(['ingest']);
    expect(byName['synthetics probe (eu-west)']).toEqual(['ingest', 'cloud']);
    expect(byName['grafana (read)']).toEqual(['ingest', 'read']);

    await rejects(
      call(router, 'POST', `/projects/api-keys/${PROJECT_ID}`, { name: 'x', scopes: ['admin'] }),
      400,
    );
    const created = await call<Key>(router, 'POST', `/projects/api-keys/${PROJECT_ID}`, {
      name: 'cloud probe',
      scopes: ['read', 'cloud'],
    });
    expect(created.scopes).toEqual(['ingest', 'cloud', 'read']);
    // Synthetics destinations mint one on the Site, through the control plane.
    const viaSite = await call<Key>(
      router,
      'POST',
      `/sites/${DEMO_SITE_ID}/api/v1/projects/api-keys/${PROJECT_ID}`,
      { name: 'synthetics probes (eu)', scopes: [] },
    );
    expect(viaSite.scopes).toEqual(['ingest']);

    await call(router, 'PUT', `/projects/api-keys/${PROJECT_ID}/${created.id}`, {
      scopes: ['cloud'],
    });
    const after = await call<{ apiKeys: Key[] }>(router, 'GET', `/projects/api-keys/${PROJECT_ID}`);
    expect(after.apiKeys.find((k) => k.id === created.id)?.scopes).toEqual(['ingest', 'cloud']);
    const verify = await call<{ scopes?: string[] }>(
      router,
      'POST',
      `/projects/api-keys/${PROJECT_ID}/verify`,
      { token: created.token },
    );
    expect(verify.scopes).toEqual(['ingest', 'cloud']);
    const log = await call<AuditPage>(router, 'GET', `/projects/${PROJECT_ID}/audit-logs?limit=1`);
    expect(log.auditLogs[0].message).toMatch(
      /^API key scopes changed: cloud probe \(obz_demo_\w+\.\.\.\): ingest cloud read -> ingest cloud$/,
    );
  });

  it('MFA setup needs a recent sign-in; resetting your own MFA signs you out', async () => {
    await call(router, 'POST', `/users/${DEMO_USER_ID}/reset-mfa`);
    expect(isSignedOut()).toBe(true);
    // No recent sign-in in this session: sign in again first.
    await expect(call(router, 'POST', '/users/mfa/setup')).rejects.toMatchObject({
      status: 403,
      message: 'sign out and sign in again to set up two-factor authentication',
    });
    const signIn = await call<SignInResponse>(router, 'POST', '/users/signin', {
      email: 'alex.rivera@harborline.example.com',
      password: 'Xk3m9qrt7wze-42',
    });
    expect(signIn).toMatchObject({ mfaSetupRequired: true });
    await call(router, 'POST', '/users/mfa/login-setup', { mfaToken: signIn.mfaToken });
    await call(router, 'POST', '/users/mfa/login-enable', {
      mfaToken: signIn.mfaToken,
      code: '301744',
    });
    expect(isSignedOut()).toBe(false);
    expect(isFreshSignIn()).toBe(true);
    await expect(call(router, 'POST', '/users/mfa/setup')).rejects.toMatchObject({
      status: 400,
      message: 'MFA is already enabled',
    });
    startSession(Date.now() - 11 * 60_000);
    expect(isFreshSignIn()).toBe(false);
  });

  it('keeps a visitor signed in across reloads until they sign out (v1.3.5)', async () => {
    await expect(call(router, 'POST', '/users/session/refresh')).rejects.toMatchObject({
      status: 401,
    });
    await call(router, 'POST', '/users/mfa/login-verify', { code: '301744' });
    await expect(call(router, 'POST', '/users/session/refresh')).resolves.toMatchObject({
      token: expect.any(String),
    });
    await call(router, 'POST', '/users/session/end');
    expect(hasSession()).toBe(false);
    startSession();
    await call(router, 'POST', '/users/logout-all');
    expect(hasSession()).toBe(false);
    expect(isSignedOut()).toBe(true);
  });
});

describe('demo central notification settings', () => {
  const settings = routerWith(alerting);
  beforeEach(() => resetDemo());

  it('is the control plane view with the one Site in sync', async () => {
    const sync = await call<SettingsSync>(settings, 'GET', '/settings/sync');
    expect(sync.mode).toBe('control-plane');
    expect(sync.sites).toEqual([expect.objectContaining({ siteId: DEMO_SITE_ID, current: true })]);
    const channels = await call<SettingsChannel[]>(settings, 'GET', '/settings/channels');
    expect(channels.length).toBeGreaterThan(0);
    expect(channels.every((c) => c.source === 'central' && c.scope)).toBe(true);
    expect(await call(settings, 'GET', '/settings/smtp')).toMatchObject({ source: 'central' });
  });
});
