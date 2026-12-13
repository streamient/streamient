import { ApiError } from './errors.js';

/**
 * API client for MCP server to communicate with the main Streamient app.
 */
export class ApiClient {
  constructor(baseUrl, token, clientIp = null, requestSignal) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.auth = typeof token === 'string'
      ? { scheme: 'Token', token }
      : { scheme: token?.scheme || 'Token', token: token?.token || '' };
    this.mcpClient = null;
    this.clientIp = clientIp;
    this.requestSignal = requestSignal;
  }

  setMcpClient(clientInfo) {
    this.mcpClient = clientInfo;
  }

  setAuth(token) {
    this.auth = typeof token === 'string'
      ? { scheme: 'Token', token }
      : { scheme: token?.scheme || 'Token', token: token?.token || '' };
  }

  async request(method, path, body, signal) {
    const url = `${this.baseUrl}/api/v1${path}`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `${this.auth.scheme} ${this.auth.token}`,
    };
    if (this.clientIp) headers['X-Forwarded-For'] = this.clientIp;
    if (this.mcpClient) headers['X-MCP-Client'] = this.mcpClient;
    const options = { method, headers, signal: AbortSignal.any([AbortSignal.timeout(30000), this.requestSignal, signal].filter(Boolean)) };

    if (body && method !== 'GET') {
      options.body = JSON.stringify(body);
    }

    const response = await fetch(url, options);
    this.lastStatus = response.status;
    if (!response.ok) throw await ApiError.fromResponse(method, response);
    // Never interpret a legacy full record as a requested v5 text window.
    if (this.requireV5Reads && method === 'GET' && !path.startsWith('/features') && !(Number(response.headers.get('X-Streamient-Retrieval-Version')) >= 5)) {
      this.retrievalChanged = true;
      await response.body?.cancel().catch(() => {});
      throw new ApiError(method, 409, 'unsupported_retrieval_version');
    }
    return response.json();
  }

  get(path, signal) {
    return this.request('GET', path, undefined, signal);
  }
  post(path, body, signal) {
    return this.request('POST', path, body, signal);
  }
  put(path, body, signal) {
    return this.request('PUT', path, body, signal);
  }
  delete(path, signal) {
    return this.request('DELETE', path, undefined, signal);
  }
}
