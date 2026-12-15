import { ToolCallerError } from '@supabase/mcp-utils';
import { z } from 'zod/v4';
import type { AuthOperations } from '../platform/types.js';
import { authUrlConfigSchema } from '../platform/types.js';
import { injectableTool, type ToolDefs } from './util.js';

type AuthToolsOptions = {
  auth: AuthOperations;
  projectId?: string;
  readOnly?: boolean;
};

const VALID_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;
const DISALLOWED_SCHEMES = new Set([
  'javascript',
  'data',
  'vbscript',
  'blob',
  'file',
]);

const getAuthUrlConfigInputSchema = z.object({
  project_id: z.string(),
});

const getAuthUrlConfigOutputSchema = authUrlConfigSchema;

const updateAuthUrlConfigInputSchema = z.object({
  project_id: z.string(),
  site_url: z
    .string()
    .optional()
    .describe(
      'The default fallback Site URL for auth redirects (e.g. https://app.example.com). Must be a concrete URL without wildcards.'
    ),
  add_redirect_urls: z
    .array(z.string())
    .optional()
    .describe(
      'Redirect URLs or patterns to add to the allow list (supports custom mobile schemes like myapp://auth/callback and path wildcards like http://localhost:3000/*).'
    ),
  remove_redirect_urls: z
    .array(z.string())
    .optional()
    .describe('Exact redirect URL entries to remove from the allow list.'),
});

const updateAuthUrlConfigOutputSchema = authUrlConfigSchema.extend({
  warnings: z.array(z.string()),
});

function hasWildcard(value: string): boolean {
  return value.includes('*') || value.includes('?');
}

function parseScheme(
  value: string,
  label: string
): { scheme: string; lowerScheme: string; afterScheme: string } {
  const colonIndex = value.indexOf(':');
  if (colonIndex === -1) {
    if (hasWildcard(value)) {
      throw new ToolCallerError(
        `Bare wildcard "${value}" is not allowed in ${label}. Provide a full URL with an explicit scheme.`
      );
    }
    throw new ToolCallerError(
      `${label} entry "${value}" must include a URL scheme (e.g. https://example.com/callback or myapp://auth/callback).`
    );
  }

  const scheme = value.slice(0, colonIndex);
  if (hasWildcard(scheme)) {
    throw new ToolCallerError(
      `Wildcard scheme in "${value}" is not allowed in ${label}.`
    );
  }

  if (!VALID_SCHEME_PATTERN.test(scheme)) {
    throw new ToolCallerError(
      `Invalid URL scheme "${scheme}" in ${label} entry "${value}".`
    );
  }

  const lowerScheme = scheme.toLowerCase();
  if (DISALLOWED_SCHEMES.has(lowerScheme)) {
    throw new ToolCallerError(
      `Scheme "${lowerScheme}:" is not allowed in ${label}.`
    );
  }

  return {
    scheme,
    lowerScheme,
    afterScheme: value.slice(colonIndex + 1),
  };
}

function extractHttpHost(
  value: string,
  lowerScheme: string,
  afterScheme: string,
  label: string
): string {
  if (!afterScheme.startsWith('//')) {
    throw new ToolCallerError(
      `${label} entry "${value}" must start with "${lowerScheme}://".`
    );
  }

  const rest = afterScheme.slice(2);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);

  if (!authority) {
    throw new ToolCallerError(`${label} entry "${value}" must include a host.`);
  }

  if (authority.includes('@')) {
    throw new ToolCallerError(
      `${label} entry "${value}" must not contain userinfo (@).`
    );
  }

  let host: string;
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']');
    if (closeBracket === -1) {
      throw new ToolCallerError(
        `${label} entry "${value}" has an invalid IPv6 host.`
      );
    }
    host = authority.slice(0, closeBracket + 1);
  } else {
    host = authority.split(':')[0] ?? '';
  }

  if (!host) {
    throw new ToolCallerError(`${label} entry "${value}" must include a host.`);
  }

  return host;
}

function validateSiteUrl(raw: string): string {
  const value = raw.trim();
  if (!value) {
    throw new ToolCallerError('site_url must not be empty.');
  }
  if (value.includes(',')) {
    throw new ToolCallerError('site_url must not contain commas.');
  }
  if (/\s/.test(value)) {
    throw new ToolCallerError('site_url must not contain whitespace.');
  }
  if (hasWildcard(value)) {
    throw new ToolCallerError(
      'site_url must be a concrete URL and must not contain wildcards.'
    );
  }

  const { lowerScheme, afterScheme } = parseScheme(value, 'site_url');
  if (lowerScheme === 'http' || lowerScheme === 'https') {
    extractHttpHost(value, lowerScheme, afterScheme, 'site_url');
  } else if (!afterScheme || afterScheme === '//') {
    throw new ToolCallerError(
      `site_url "${value}" must include a path or host after the scheme.`
    );
  }

  try {
    new URL(value);
  } catch {
    throw new ToolCallerError(`site_url "${value}" is not a valid URL.`);
  }

  return value;
}

function validateAddRedirectUrl(raw: string): {
  url: string;
  warning?: string;
} {
  const value = raw.trim();
  if (!value) {
    throw new ToolCallerError(
      'add_redirect_urls entries must not be empty or whitespace-only.'
    );
  }
  if (value.includes(',')) {
    throw new ToolCallerError(
      `Redirect URL "${value}" must not contain commas (uri_allow_list is comma-separated).`
    );
  }
  if (/\s/.test(value)) {
    throw new ToolCallerError(
      `Redirect URL "${value}" must not contain whitespace.`
    );
  }

  const { lowerScheme, afterScheme } = parseScheme(value, 'add_redirect_urls');

  if (lowerScheme === 'http' || lowerScheme === 'https') {
    const host = extractHttpHost(
      value,
      lowerScheme,
      afterScheme,
      'add_redirect_urls'
    );

    if (hasWildcard(host)) {
      if (/^[*?.]+$/.test(host)) {
        throw new ToolCallerError(
          `Wildcard-only host in "${value}" is not allowed in add_redirect_urls.`
        );
      }

      return {
        url: value,
        warning: `Redirect URL "${value}" uses a wildcard host ("${host}"), which broadens allowed redirect targets; prefer exact hosts in production.`,
      };
    }

    return { url: value };
  }

  if (!afterScheme || afterScheme === '//') {
    throw new ToolCallerError(
      `Redirect URL "${value}" must include a host or path after "${lowerScheme}:".`
    );
  }

  return { url: value };
}

function validateRemoveRedirectUrl(raw: string): string {
  const value = raw.trim();
  if (!value) {
    throw new ToolCallerError(
      'remove_redirect_urls entries must not be empty or whitespace-only.'
    );
  }
  if (value.includes(',')) {
    throw new ToolCallerError(
      `Redirect URL "${value}" in remove_redirect_urls must not contain commas.`
    );
  }
  return value;
}

export const authToolDefs = {
  get_auth_url_config: {
    description:
      'Gets the Auth URL configuration (Site URL and Redirect URLs allow list) for a Supabase project. Returns only URL settings and never exposes auth secrets.',
    parameters: getAuthUrlConfigInputSchema,
    outputSchema: getAuthUrlConfigOutputSchema,
    annotations: {
      title: 'Get auth URL config',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  update_auth_url_config: {
    description:
      'Updates the Auth URL configuration (Site URL and/or Redirect URLs allow list) for a Supabase project. Adds or removes specific redirect URL entries without replacing the rest of the allow list.',
    parameters: updateAuthUrlConfigInputSchema,
    outputSchema: updateAuthUrlConfigOutputSchema,
    annotations: {
      title: 'Update auth URL config',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
} as const satisfies ToolDefs;

export function getAuthTools({ auth, projectId, readOnly }: AuthToolsOptions) {
  const project_id = projectId;

  return {
    get_auth_url_config: injectableTool({
      ...authToolDefs.get_auth_url_config,
      inject: { project_id },
      execute: async ({ project_id }) => {
        return await auth.getAuthUrlConfig(project_id);
      },
    }),
    update_auth_url_config: injectableTool({
      ...authToolDefs.update_auth_url_config,
      inject: { project_id },
      execute: async ({
        project_id,
        site_url,
        add_redirect_urls,
        remove_redirect_urls,
      }) => {
        if (readOnly) {
          throw new ToolCallerError(
            'Cannot update auth URL config in read-only mode.'
          );
        }

        const validatedSiteUrl =
          site_url !== undefined ? validateSiteUrl(site_url) : undefined;

        const warnings: string[] = [];
        const addUrls: string[] = [];
        const addSet = new Set<string>();
        for (const raw of add_redirect_urls ?? []) {
          const { url, warning } = validateAddRedirectUrl(raw);
          if (!addSet.has(url)) {
            addSet.add(url);
            addUrls.push(url);
            if (warning) {
              warnings.push(warning);
            }
          }
        }

        const removeSet = new Set<string>();
        for (const raw of remove_redirect_urls ?? []) {
          removeSet.add(validateRemoveRedirectUrl(raw));
        }

        for (const url of addUrls) {
          if (removeSet.has(url)) {
            throw new ToolCallerError(
              `Redirect URL "${url}" cannot appear in both add_redirect_urls and remove_redirect_urls.`
            );
          }
        }

        const hasRedirectChanges = addUrls.length > 0 || removeSet.size > 0;
        if (validatedSiteUrl === undefined && !hasRedirectChanges) {
          throw new ToolCallerError(
            'Provide at least one of site_url, add_redirect_urls, or remove_redirect_urls.'
          );
        }

        let nextRedirectUrls: string[] | undefined;
        if (hasRedirectChanges) {
          // Note: PATCH /v1/projects/{ref}/config/auth replaces uri_allow_list
          // as a single comma-separated string with no atomic add/remove or
          // precondition header, so concurrent updates have a read-modify-write race.
          const current = await auth.getAuthUrlConfig(project_id);
          const seen = new Set<string>();
          nextRedirectUrls = [];

          for (const url of current.redirect_urls) {
            if (!removeSet.has(url) && !seen.has(url)) {
              seen.add(url);
              nextRedirectUrls.push(url);
            }
          }

          for (const url of addUrls) {
            if (!seen.has(url)) {
              seen.add(url);
              nextRedirectUrls.push(url);
            }
          }
        }

        const updated = await auth.updateAuthUrlConfig(project_id, {
          ...(validatedSiteUrl !== undefined
            ? { site_url: validatedSiteUrl }
            : {}),
          ...(nextRedirectUrls !== undefined
            ? { redirect_urls: nextRedirectUrls }
            : {}),
        });

        return {
          ...updated,
          warnings,
        };
      },
    }),
  };
}
