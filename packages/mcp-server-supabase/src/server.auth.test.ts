import { isToolCallerError } from '@supabase/mcp-utils';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  createProjectFixture,
  MOCK_AUTH_CONFIG_SECRETS,
} from '../test/mocks.js';
import { createServerHarness } from '../test/server-harness.js';

const harness = createServerHarness();
const setup = harness.setup;

beforeEach(() => harness.reset());
afterEach(() => harness.close());

function expectNoAuthSecrets(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const [key, secret] of Object.entries(MOCK_AUTH_CONFIG_SECRETS)) {
    expect(
      serialized,
      `Tool output must not contain secret key "${key}"`
    ).not.toContain(key);
    expect(
      serialized,
      `Tool output must not contain secret value for "${key}"`
    ).not.toContain(secret);
  }
}

describe('auth tools availability', () => {
  test('auth tools are absent by default and present with features: ["auth"]', async () => {
    const defaultSession = await setup();
    const defaultNames = (await defaultSession.client.listTools()).tools.map(
      (tool) => tool.name
    );

    expect(defaultNames).not.toContain('get_auth_url_config');
    expect(defaultNames).not.toContain('update_auth_url_config');

    const authSession = await setup({ features: ['auth'] });
    const { tools } = await authSession.client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual([
      'get_auth_url_config',
      'update_auth_url_config',
    ]);

    const getTool = tools.find((tool) => tool.name === 'get_auth_url_config');
    const updateTool = tools.find(
      (tool) => tool.name === 'update_auth_url_config'
    );

    expect(getTool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(updateTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  test('read-only mode hides update_auth_url_config and rejects direct calls', async () => {
    const callerErrors: unknown[] = [];
    const { client, callTool } = await setup({
      readOnly: true,
      features: ['auth'],
      onToolCall: (details) => {
        if (!details.success) {
          callerErrors.push(details.error);
        }
      },
    });

    const { project } = await createProjectFixture();

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['get_auth_url_config']);

    await expect(
      callTool({
        name: 'update_auth_url_config',
        arguments: {
          project_id: project.id,
          add_redirect_urls: ['kado://auth'],
        },
      })
    ).rejects.toThrow('Cannot update auth URL config in read-only mode.');

    expect(project.authConfigPatchBodies).toEqual([]);
    expect(callerErrors.map(isToolCallerError)).toEqual([true]);
  });

  test('project-scoped server omits project_id and injects it automatically', async () => {
    const { project } = await createProjectFixture();
    const { client, callTool } = await setup({
      projectId: project.id,
      features: ['auth'],
    });

    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.inputSchema.properties ?? {}).not.toHaveProperty(
        'project_id'
      );
    }

    const result = await callTool({
      name: 'get_auth_url_config',
      arguments: {},
    });

    expect(result).toEqual({
      site_url: 'http://localhost:3000',
      redirect_urls: [
        'http://localhost:3000/*',
        'https://app.example.com/auth/callback',
      ],
    });
    expectNoAuthSecrets(result);
  });
});

describe('get_auth_url_config', () => {
  test('returns projected site_url and parsed redirect_urls without secrets', async () => {
    const { callTool } = await setup({ features: ['auth'] });
    const { project } = await createProjectFixture();

    project.authConfig.site_url = 'https://app.example.com';
    project.authConfig.uri_allow_list =
      ' http://localhost:3000/* , , https://app.example.com/callback , kado://auth , ';

    const result = await callTool({
      name: 'get_auth_url_config',
      arguments: {
        project_id: project.id,
      },
    });

    expect(result).toEqual({
      site_url: 'https://app.example.com',
      redirect_urls: [
        'http://localhost:3000/*',
        'https://app.example.com/callback',
        'kado://auth',
      ],
    });
    expect(Object.keys(result).sort()).toEqual(['redirect_urls', 'site_url']);
    expectNoAuthSecrets(result);
  });

  test('handles null site_url and null or empty uri_allow_list', async () => {
    const { callTool } = await setup({ features: ['auth'] });
    const { project } = await createProjectFixture();

    project.authConfig.site_url = null;
    project.authConfig.uri_allow_list = null;

    const result = await callTool({
      name: 'get_auth_url_config',
      arguments: {
        project_id: project.id,
      },
    });

    expect(result).toEqual({
      site_url: null,
      redirect_urls: [],
    });
    expectNoAuthSecrets(result);
  });
});

describe('update_auth_url_config', () => {
  test('adds custom mobile deep-link schemes and deduplicates entries', async () => {
    const { callTool } = await setup({ features: ['auth'] });
    const { project } = await createProjectFixture();

    project.authConfig.uri_allow_list =
      'http://localhost:3000/*, http://localhost:3000/*, https://app.example.com/callback';

    const result = await callTool({
      name: 'update_auth_url_config',
      arguments: {
        project_id: project.id,
        add_redirect_urls: [
          ' kado://auth ',
          'lowee-test://auth/callback',
          'com.example.app://callback',
          'myapp://**',
          'https://app.example.com/callback',
          'kado://auth',
        ],
      },
    });

    expect(result).toEqual({
      site_url: 'http://localhost:3000',
      redirect_urls: [
        'http://localhost:3000/*',
        'https://app.example.com/callback',
        'kado://auth',
        'lowee-test://auth/callback',
        'com.example.app://callback',
        'myapp://**',
      ],
      warnings: [],
    });
    expect(project.authConfigPatchBodies).toEqual([
      {
        uri_allow_list:
          'http://localhost:3000/*,https://app.example.com/callback,kado://auth,lowee-test://auth/callback,com.example.app://callback,myapp://**',
      },
    ]);
    expectNoAuthSecrets(result);
  });

  test('removes redirect URLs including clearing the last entry and removing legacy wildcards', async () => {
    const { callTool } = await setup({ features: ['auth'] });
    const { project } = await createProjectFixture();

    project.authConfig.uri_allow_list = '*, https://app.example.com/callback';

    const first = await callTool({
      name: 'update_auth_url_config',
      arguments: {
        project_id: project.id,
        remove_redirect_urls: ['*', 'https://missing.example.com'],
      },
    });

    expect(first).toEqual({
      site_url: 'http://localhost:3000',
      redirect_urls: ['https://app.example.com/callback'],
      warnings: [],
    });

    const second = await callTool({
      name: 'update_auth_url_config',
      arguments: {
        project_id: project.id,
        remove_redirect_urls: ['https://app.example.com/callback'],
      },
    });

    expect(second).toEqual({
      site_url: 'http://localhost:3000',
      redirect_urls: [],
      warnings: [],
    });
    expect(project.authConfigPatchBodies).toEqual([
      { uri_allow_list: 'https://app.example.com/callback' },
      { uri_allow_list: '' },
    ]);
    expectNoAuthSecrets(second);
  });

  test('updates site_url alone without sending uri_allow_list in PATCH body', async () => {
    const { callTool } = await setup({ features: ['auth'] });
    const { project } = await createProjectFixture();

    const result = await callTool({
      name: 'update_auth_url_config',
      arguments: {
        project_id: project.id,
        site_url: 'https://app.example.com',
      },
    });

    expect(result).toEqual({
      site_url: 'https://app.example.com',
      redirect_urls: [
        'http://localhost:3000/*',
        'https://app.example.com/auth/callback',
      ],
      warnings: [],
    });
    expect(project.authConfigPatchBodies).toEqual([
      { site_url: 'https://app.example.com' },
    ]);
    expectNoAuthSecrets(result);
  });

  test('updates site_url, additions, and removals together with only URL fields in PATCH body', async () => {
    const { callTool } = await setup({ features: ['auth'] });
    const { project } = await createProjectFixture();

    const result = await callTool({
      name: 'update_auth_url_config',
      arguments: {
        project_id: project.id,
        site_url: 'https://prod.example.com',
        remove_redirect_urls: ['http://localhost:3000/*'],
        add_redirect_urls: ['kado://auth'],
      },
    });

    expect(result).toEqual({
      site_url: 'https://prod.example.com',
      redirect_urls: ['https://app.example.com/auth/callback', 'kado://auth'],
      warnings: [],
    });
    expect(project.authConfigPatchBodies).toEqual([
      {
        site_url: 'https://prod.example.com',
        uri_allow_list: 'https://app.example.com/auth/callback,kado://auth',
      },
    ]);
    expectNoAuthSecrets(result);
  });

  test('warns on wildcard hosts while still applying the update', async () => {
    const { callTool } = await setup({ features: ['auth'] });
    const { project } = await createProjectFixture();

    const result = await callTool({
      name: 'update_auth_url_config',
      arguments: {
        project_id: project.id,
        add_redirect_urls: [
          'https://*.example.com/**',
          'https://*.example.com/**',
          'https://my-app-*.vercel.app/*',
          'https://exact.example.com/**',
        ],
      },
    });

    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain('https://*.example.com/**');
    expect(result.warnings[1]).toContain('https://my-app-*.vercel.app/*');
    expect(result.redirect_urls).toEqual([
      'http://localhost:3000/*',
      'https://app.example.com/auth/callback',
      'https://*.example.com/**',
      'https://my-app-*.vercel.app/*',
      'https://exact.example.com/**',
    ]);
    expectNoAuthSecrets(result);
  });

  test.each([
    {
      label: 'no changes provided',
      args: {},
      expectedError: 'Provide at least one of site_url',
    },
    {
      label: 'empty arrays only',
      args: { add_redirect_urls: [], remove_redirect_urls: [] },
      expectedError: 'Provide at least one of site_url',
    },
    {
      label: 'empty string in add_redirect_urls',
      args: { add_redirect_urls: [''] },
      expectedError: 'must not be empty',
    },
    {
      label: 'whitespace-only string in add_redirect_urls',
      args: { add_redirect_urls: ['   '] },
      expectedError: 'must not be empty',
    },
    {
      label: 'empty string in remove_redirect_urls',
      args: { remove_redirect_urls: [''] },
      expectedError: 'must not be empty',
    },
    {
      label: 'entry containing comma in add_redirect_urls',
      args: {
        add_redirect_urls: ['https://a.example.com,https://b.example.com'],
      },
      expectedError: 'must not contain commas',
    },
    {
      label: 'entry containing comma in remove_redirect_urls',
      args: {
        remove_redirect_urls: ['https://a.example.com,https://b.example.com'],
      },
      expectedError: 'must not contain commas',
    },
    {
      label: 'entry containing whitespace',
      args: { add_redirect_urls: ['https://a.example.com /callback'] },
      expectedError: 'must not contain whitespace',
    },
    {
      label: 'bare wildcard *',
      args: { add_redirect_urls: ['*'] },
      expectedError: 'Bare wildcard',
    },
    {
      label: 'bare wildcard **',
      args: { add_redirect_urls: ['**'] },
      expectedError: 'Bare wildcard',
    },
    {
      label: 'bare wildcard domain without scheme',
      args: { add_redirect_urls: ['*.example.com'] },
      expectedError: 'Bare wildcard',
    },
    {
      label: 'missing scheme',
      args: { add_redirect_urls: ['example.com/callback'] },
      expectedError: 'must include a URL scheme',
    },
    {
      label: 'wildcard scheme *://',
      args: { add_redirect_urls: ['*://example.com/callback'] },
      expectedError: 'Wildcard scheme',
    },
    {
      label: 'partial wildcard scheme http*://',
      args: { add_redirect_urls: ['http*://example.com/callback'] },
      expectedError: 'Wildcard scheme',
    },
    {
      label: 'wildcard-only host https://*',
      args: { add_redirect_urls: ['https://*'] },
      expectedError: 'Wildcard-only host',
    },
    {
      label: 'wildcard-only host https://**/*',
      args: { add_redirect_urls: ['https://**/*'] },
      expectedError: 'Wildcard-only host',
    },
    {
      label: 'disallowed javascript scheme',
      args: { add_redirect_urls: ['javascript:alert(1)'] },
      expectedError: 'not allowed',
    },
    {
      label: 'userinfo in http URL',
      args: {
        add_redirect_urls: ['https://good.example.com@evil.example.com'],
      },
      expectedError: 'userinfo',
    },
    {
      label: 'empty custom scheme target',
      args: { add_redirect_urls: ['kado://'] },
      expectedError: 'must include a host or path',
    },
    {
      label: 'empty site_url',
      args: { site_url: '   ' },
      expectedError: 'site_url must not be empty',
    },
    {
      label: 'comma in site_url',
      args: { site_url: 'https://a.example.com,https://b.example.com' },
      expectedError: 'site_url must not contain commas',
    },
    {
      label: 'wildcard in site_url',
      args: { site_url: 'https://*.example.com' },
      expectedError: 'must not contain wildcards',
    },
    {
      label: 'same URL in both add and remove',
      args: {
        add_redirect_urls: ['kado://auth'],
        remove_redirect_urls: ['kado://auth'],
      },
      expectedError: 'cannot appear in both',
    },
  ])(
    'rejects invalid input ($label) without sending a PATCH',
    async ({ args, expectedError }) => {
      const callerErrors: unknown[] = [];
      const { callTool } = await setup({
        features: ['auth'],
        onToolCall: (details) => {
          if (!details.success) {
            callerErrors.push(details.error);
          }
        },
      });
      const { project } = await createProjectFixture();

      await expect(
        callTool({
          name: 'update_auth_url_config',
          arguments: {
            project_id: project.id,
            ...args,
          },
        })
      ).rejects.toThrow(expectedError);

      expect(project.authConfigPatchBodies).toEqual([]);
      expect(callerErrors.map(isToolCallerError)).toEqual([true]);
    }
  );
});
