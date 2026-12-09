import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { DomainError, fail } from './domain.js';
import type { Operation } from './runtime.js';

export { dataDirectory } from './paths.js';
export function privateJson(path: string): unknown {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > 16384) fail('unsafe_credential_file');
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}
const credentialSchema = z.object({ data_dir: z.string(), token: z.string().regex(/^[a-f0-9]{64}$/), session: z.object({ id:z.string(), workspace:z.string(), alias:z.string(), provider:z.string() }).passthrough() }).strict();
export function credential(path: string) { return credentialSchema.parse(privateJson(path)); }
function hasErrorCode(error: unknown, code: string) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
export async function request(directory: string, token: string, path: string, payload: unknown, options?: { timeoutMs?: number }): Promise<unknown> {
  let descriptor: unknown;
  try { descriptor = privateJson(join(directory, 'connection.json')); }
  catch (error) { if (hasErrorCode(error,'ENOENT')) fail('daemon_unavailable'); throw error; }
  const connection = z.object({ url: z.string(), instance: z.string() }).parse(descriptor);
  const url = new URL(connection.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail('unsafe_endpoint');
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text) > 131072) fail('request_too_large');
  try {
    const response = await fetch(new URL(path, url), { method:'POST', headers:{ authorization:`Bearer ${token}`, 'content-type':'application/json' }, body:text, redirect:'error', signal:AbortSignal.timeout(options?.timeoutMs ?? 15000) });
    // A non-OK status means the runtime rolled back, so an unreadable error body is a definite failure, not an uncertain write.
    if (!response.ok) {
      let body: unknown;
      try { body = await readJson(response); } catch { fail('invalid_response'); }
      const error = z.object({ error:z.string() }).safeParse(body);
      fail(error.success ? error.data.error : 'invalid_response');
    }
    return await readJson(response);
  } catch (error) {
    if (error instanceof DomainError) throw error;
    if (error instanceof Error && hasErrorCode(error.cause,'ECONNREFUSED')) fail('daemon_unavailable');
    fail('response_uncertain');
  }
}
async function readJson(response: Response): Promise<unknown> {
    let resultText = '';
    let size = 0;
    const reader = response.body?.getReader();
    if (!reader) fail('response_uncertain');
    const decoder = new TextDecoder('utf-8',{fatal:true});
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength; if (size > 16384) fail('response_too_large');
        resultText += decoder.decode(value, { stream:true });
      }
      resultText += decoder.decode();
    } finally { await reader.cancel().catch(() => {}); }
    return JSON.parse(resultText);
}
export function sessionCall(file: string, operation: Operation, args: unknown) {
  const config = credential(file);
  return request(config.data_dir, config.token, '/v1/session', { operation, args });
}
export function adminCall(directory: string, path: '/v1/register' | '/v1/revoke' | '/v1/managed', args: unknown) {
  const admin = z.object({ token:z.string() }).parse(privateJson(join(directory, 'admin.json')));
  return request(directory, admin.token, path, args);
}
