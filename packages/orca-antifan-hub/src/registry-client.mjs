import * as http from 'node:http';

export const REGISTRY_HOST = '127.0.0.1';
export const DEFAULT_REGISTRY_PORT = 20150;
export const REGISTRY_PORT_ENV = 'ANTIFAN_REGISTRY_PORT';
export const DEFAULT_TIMEOUT_MS = 3000;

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

function extractProjectId(body) {
  if (!body || typeof body !== 'object') return null;
  const candidates = [body.id, body.projectId, body.project?.id];
  for (const candidate of candidates) {
    const trimmed = readTrimmedString(candidate);
    if (trimmed.length > 0) return trimmed;
  }
  return null;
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
        return {
          ok: true,
          status: res.status,
          id: extractProjectId(res.body),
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
          error: res.error,
          body: null,
        };
      }

      if (res.status >= 200 && res.status < 300) {
        return {
          ok: true,
          status: res.status,
          id: trimmedId,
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
        error: serverError,
        body: res.body,
      };
    },
  };
}

export async function registerProject(input, options = {}) {
  return createRegistryClient(options).registerProject(input);
}

export async function unregisterProject(id, options = {}) {
  return createRegistryClient(options).unregisterProject(id);
}
