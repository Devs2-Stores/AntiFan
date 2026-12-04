import * as http from 'node:http';

export const REGISTRY_HOST = '127.0.0.1';
export const DEFAULT_REGISTRY_PORT = 20150;
export const REGISTRY_PORT_ENV = 'ANTIFAN_REGISTRY_PORT';
// AntiFan's main thread can stall for seconds while the app rebuilds a tab inventory;
// a 3s socket timeout turned every such stall into a failed registration.
export const DEFAULT_TIMEOUT_MS = 15000;

const VALID_ROLES = new Set(['project', 'worker']);

function readTrimmedString(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

export function resolveRegistryPort(env = process.env, explicitPort) {
  if (explicitPort !== undefined && explicitPort !== null) {
    if (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) {
      throw new RangeError(`Invalid registry port: ${String(explicitPort)}`);
    }
    return explicitPort;
  }

  const raw = env?.[REGISTRY_PORT_ENV];
  if (raw === undefined || raw === null) {
    return DEFAULT_REGISTRY_PORT;
  }

  const trimmed = String(raw).trim();
  if (trimmed.length === 0) {
    return DEFAULT_REGISTRY_PORT;
  }

  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(`Invalid ${REGISTRY_PORT_ENV}: ${trimmed}`);
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new RangeError(`Out-of-range ${REGISTRY_PORT_ENV}: ${trimmed}`);
  }
  return parsed;
}

function parseJsonSafe(rawText) {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function firstNonBlank(candidates) {
  for (const candidate of candidates) {
    const trimmed = readTrimmedString(candidate);
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

function extractIds(body) {
  if (!body || typeof body !== 'object') {
    return { id: null, projectId: null, workspaceId: null };
  }
  const explicitProjectId = firstNonBlank([body.projectId, body.project?.id, body.parentProjectId]);
  const explicitWorkspaceId = firstNonBlank([body.workspaceId, body.workspace?.id]);
  const genericId = readTrimmedString(body.id) || null;

  const projectId =
    explicitProjectId ??
    (explicitWorkspaceId
      ? genericId && genericId !== explicitWorkspaceId
        ? genericId
        : null
      : genericId);
  const workspaceId =
    explicitWorkspaceId ??
    (explicitProjectId && genericId && genericId !== explicitProjectId ? genericId : null);
  const id = genericId ?? explicitProjectId ?? explicitWorkspaceId ?? null;

  return { id, projectId, workspaceId };
}

function sendJsonRequest({ port, method, path: reqPath, payload, timeoutMs }) {
  return new Promise((resolve) => {
    const bodyText = payload === undefined ? undefined : JSON.stringify(payload);
    const headers = {
      Accept: 'application/json',
      Connection: 'close',
    };
    if (bodyText !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(bodyText, 'utf8'));
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        host: REGISTRY_HOST,
        port,
        method,
        path: reqPath,
        agent: false,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          const parsedBody = parseJsonSafe(rawText);
          const status = res.statusCode ?? 0;
          finish({
            transportOk: true,
            status,
            body: parsedBody,
            rawText,
          });
        });
        res.on('error', (err) => {
          finish({
            transportOk: false,
            status: 0,
            code: err?.code ?? 'RESPONSE_FAILED',
            error: err?.message ?? String(err),
            body: null,
          });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    });

    req.on('error', (err) => {
      finish({
        transportOk: false,
        status: 0,
        code: err?.code ?? 'REQUEST_FAILED',
        error: err?.message ?? String(err),
        body: null,
      });
    });

    if (bodyText !== undefined) {
      req.write(bodyText);
    }
    req.end();
  });
}

export function createRegistryClient(options = {}) {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  function currentPort() {
    return resolveRegistryPort(options.env ?? process.env, options.port);
  }

  return {
    getBaseUrl() {
      return `http://${REGISTRY_HOST}:${currentPort()}`;
    },

    async registerProject(input) {
      const name = readTrimmedString(input?.name);
      const projectPath = readTrimmedString(input?.path);
      if (name.length === 0) {
        throw new TypeError('Project name must be a non-blank string');
      }
      if (projectPath.length === 0) {
        throw new TypeError('Project path must be a non-blank string');
      }

      const payload = { name, path: projectPath };

      const parentPath = readTrimmedString(input?.parentPath);
      if (parentPath.length > 0) {
        payload.parentPath = parentPath;
      }

      const parentProjectId = readTrimmedString(input?.parentProjectId);
      if (parentProjectId.length > 0) {
        payload.parentProjectId = parentProjectId;
      }

      if (input?.role !== undefined && input?.role !== null) {
        const role = readTrimmedString(input.role);
        if (role.length > 0) {
          if (!VALID_ROLES.has(role)) {
            throw new TypeError(`Invalid project role: ${role}`);
          }
          payload.role = role;
        }
      }

      const orchestrationRunId = readTrimmedString(input?.orchestrationRunId);
      if (orchestrationRunId.length > 0) {
        payload.orchestrationRunId = orchestrationRunId;
      }

      const port = currentPort();
      const res = await sendJsonRequest({
        port,
        method: 'POST',
        path: '/projects',
        payload,
        timeoutMs,
      });

      if (!res.transportOk) {
        return {
          ok: false,
          status: 0,
          code: res.code,
          error: res.error,
          body: null,
        };
      }

      if (res.status >= 200 && res.status < 300) {
        const ids = extractIds(res.body);
        return {
          ok: true,
          status: res.status,
          id: ids.id,
          projectId: ids.projectId,
          workspaceId: ids.workspaceId,
          body: res.body,
        };
      }

      const serverError =
        readTrimmedString(res.body?.error) ||
        readTrimmedString(res.body?.message) ||
        `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        error: serverError,
        body: res.body,
      };
    },

    async listProjects() {
      const port = currentPort();
      const res = await sendJsonRequest({
        port,
        method: 'GET',
        path: '/projects',
        timeoutMs,
      });

      if (!res.transportOk) {
        return { ok: false, status: 0, code: res.code, error: res.error, projects: [] };
      }

      if (res.status >= 200 && res.status < 300) {
        const projects = Array.isArray(res.body?.projects) ? res.body.projects : [];
        return { ok: true, status: res.status, projects };
      }

      const serverError =
        readTrimmedString(res.body?.error) ||
        readTrimmedString(res.body?.message) ||
        `HTTP ${res.status}`;
      return { ok: false, status: res.status, error: serverError, projects: [] };
    },

    // Liveness probe: any HTTP answer below 500 means the intake is up (older AntiFan builds
    // without /health answer 404); only a transport failure or 5xx counts as unhealthy.
    async health(probeTimeoutMs = 2000) {
      const res = await sendJsonRequest({
        port: currentPort(),
        method: 'GET',
        path: '/health',
        timeoutMs: probeTimeoutMs,
      });
      if (!res.transportOk) {
        return { ok: false, status: 0, code: res.code, error: res.error };
      }
      return { ok: res.status < 500, status: res.status };
    },

    async unregisterProject(id) {
      const trimmedId = readTrimmedString(id);
      if (trimmedId.length === 0) {
        throw new TypeError('Project id must be a non-blank string');
      }

      const port = currentPort();
      const res = await sendJsonRequest({
        port,
        method: 'DELETE',
        path: `/projects/${encodeURIComponent(trimmedId)}`,
        timeoutMs,
      });

      if (!res.transportOk) {
        return {
          ok: false,
          status: 0,
          code: res.code,
          id: trimmedId,
          projectId: trimmedId,
          error: res.error,
          body: null,
        };
      }

      if (res.status >= 200 && res.status < 300) {
        return {
          ok: true,
          status: res.status,
          id: trimmedId,
          projectId: trimmedId,
          body: res.body,
        };
      }

      const serverError =
        readTrimmedString(res.body?.error) ||
        readTrimmedString(res.body?.message) ||
        `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        ...(res.status === 404 ? { notFound: true } : {}),
        id: trimmedId,
        projectId: trimmedId,
        error: serverError,
        body: res.body,
      };
    },

    async unregisterWorkspace(projectId, workspaceId) {
      const trimmedProjectId = readTrimmedString(projectId);
      const trimmedWorkspaceId = readTrimmedString(workspaceId);
      if (trimmedProjectId.length === 0) {
        throw new TypeError('Project id must be a non-blank string');
      }
      if (trimmedWorkspaceId.length === 0) {
        throw new TypeError('Workspace id must be a non-blank string');
      }

      const port = currentPort();
      const res = await sendJsonRequest({
        port,
        method: 'DELETE',
        path: `/projects/${encodeURIComponent(trimmedProjectId)}/workspaces/${encodeURIComponent(trimmedWorkspaceId)}`,
        timeoutMs,
      });

      if (!res.transportOk) {
        return {
          ok: false,
          status: 0,
          code: res.code,
          projectId: trimmedProjectId,
          workspaceId: trimmedWorkspaceId,
          error: res.error,
          body: null,
        };
      }

      if (res.status >= 200 && res.status < 300) {
        return {
          ok: true,
          status: res.status,
          projectId: trimmedProjectId,
          workspaceId: trimmedWorkspaceId,
          body: res.body,
        };
      }

      const serverError =
        readTrimmedString(res.body?.error) ||
        readTrimmedString(res.body?.message) ||
        `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        ...(res.status === 404 ? { notFound: true } : {}),
        projectId: trimmedProjectId,
        workspaceId: trimmedWorkspaceId,
        error: serverError,
        body: res.body,
      };
    },

    async openProjectTab(projectId, workspaceId) {
      const trimmedProjectId = readTrimmedString(projectId);
      if (trimmedProjectId.length === 0) {
        throw new TypeError('Project id must be a non-blank string');
      }

      const trimmedWorkspaceId =
        typeof workspaceId === 'string'
          ? workspaceId.trim()
          : readTrimmedString(workspaceId?.workspaceId);
      const payload = trimmedWorkspaceId.length > 0 ? { workspaceId: trimmedWorkspaceId } : {};

      const port = currentPort();
      const res = await sendJsonRequest({
        port,
        method: 'POST',
        path: `/projects/${encodeURIComponent(trimmedProjectId)}/open`,
        payload,
        timeoutMs,
      });

      if (!res.transportOk) {
        return {
          ok: false,
          status: 0,
          opened: false,
          code: res.code,
          projectId: trimmedProjectId,
          workspaceId: trimmedWorkspaceId || null,
          error: res.error,
          body: null,
        };
      }

      if (res.status >= 200 && res.status < 300) {
        const opened = res.body?.opened !== false;
        return {
          ok: opened,
          status: res.status,
          opened,
          projectId: trimmedProjectId,
          workspaceId: trimmedWorkspaceId || null,
          ...(opened ? {} : { error: 'Not opened' }),
          body: res.body,
        };
      }

      const serverError =
        readTrimmedString(res.body?.error) ||
        readTrimmedString(res.body?.message) ||
        `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        opened: false,
        ...(res.status === 409 ? { conflict: true } : {}),
        projectId: trimmedProjectId,
        workspaceId: trimmedWorkspaceId || null,
        error: serverError,
        body: res.body,
      };
    },
  };
}

export async function registerProject(input, options = {}) {
  return createRegistryClient(options).registerProject(input);
}

export async function listProjects(options = {}) {
  return createRegistryClient(options).listProjects();
}

export async function unregisterProject(id, options = {}) {
  return createRegistryClient(options).unregisterProject(id);
}

export async function unregisterWorkspace(projectId, workspaceId, options = {}) {
  return createRegistryClient(options).unregisterWorkspace(projectId, workspaceId);
}

export async function openProjectTab(projectId, workspaceIdOrOptions, maybeOptions) {
  if (typeof workspaceIdOrOptions === 'string') {
    return createRegistryClient(maybeOptions ?? {}).openProjectTab(projectId, workspaceIdOrOptions);
  }
  const opts = workspaceIdOrOptions && typeof workspaceIdOrOptions === 'object' ? workspaceIdOrOptions : {};
  return createRegistryClient(opts).openProjectTab(projectId, opts.workspaceId);
}

export async function checkHealth(options = {}) {
  return createRegistryClient(options).health(options.probeTimeoutMs);
}
