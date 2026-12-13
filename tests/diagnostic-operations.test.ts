import { describe, expect, it } from 'vitest';
import { diagnosticOperationContext, diagnosticOperationResult, ignoresDiagnosticOperation, isQuietDiagnosticOperation } from '../src/main/diagnostic-operations';

const providerId = 'a16de6b3-6c58-49ba-988c-0ab1c438b90b';
const modelId = '0ea1b7c2-b4d4-4c17-83c1-aa4c1bb56bb7';
const secret = 'PRIVATE_TOKEN_PROMPT_BODY_DO_NOT_LOG';
describe('diagnostic operation classification excludes all credential and body fields', () => {
  it('records returned inference failures with HTTP and saved model identity, without returned text or credentials', () => {
    const value = diagnosticOperationResult('testProvider', [providerId, { modelId, apiKey: secret }], { ok: false, outcome: 'invalid-response', statusCode: 200, wireApi: 'responses', message: secret, testedModel: secret, response: secret }, 12.3);
    expect(value).toMatchObject({ level: 'warn', event: 'connection.result', context: { providerId, modelId, statusCode: 200, outcome: 'invalid-response', wireApi: 'responses', durationMs: 12 } });
    expect(JSON.stringify(value)).not.toContain(secret);
  });
  it('records unsupported model catalog separately from actual connection testing', () => {
    expect(diagnosticOperationResult('discoverModels', [providerId], { ok: false, errorCategory: 'unsupported', statusCode: 404, message: secret, models: [] }, 5)).toMatchObject({ level: 'warn', event: 'models.discovery', context: { outcome: 'unsupported', statusCode: 404, modelCount: 0 } });
  });
  it('uses only allowed metadata for BYOK provider saves and authentication errors', () => {
    const saved = diagnosticOperationResult('saveProvider', [{ name: secret, apiKey: secret }], { id: providerId, note: secret, apiKey: secret }, 2);
    expect(saved).toEqual({ level: 'info', event: 'provider.save', context: { operation: 'saveProvider', providerId, outcome: 'success', durationMs: 2 } });
    const failure = diagnosticOperationResult('testProvider', [providerId], { ok: false, statusCode: 401, outcome: 'authentication', wireApi: 'messages', message: secret }, 3);
    expect(failure).toMatchObject({ event: 'connection.result', level: 'warn', context: { statusCode: 401, wireApi: 'messages', outcome: 'authentication' } });
    expect(JSON.stringify(failure)).not.toContain(secret);
  });
  it('does not record file contents or keys returned by configuration operations', () => {
    for (const name of ['previewConfig', 'exportConfig', 'applyConfig', 'restoreOfficialConfig', 'undoToolSync'] as const) {
      const result = diagnosticOperationResult(name, ['copilot-cli'], { content: secret, modelId: secret, apiKey: secret }, 3);
      expect(result?.context).toEqual({ operation: name, toolId: 'copilot-cli', durationMs: 3, outcome: 'success' });
    }
  });
  it('ignores diagnostic queries, exports and credential copy operations to prevent loops', () => {
    for (const name of ['queryDiagnostics', 'diagnosticsText', 'exportDiagnostics', 'openDiagnosticsDir', 'copyText', 'copyConnectionKey', 'copyProviderKey', 'revealProviderKey'] as const) {
      expect(ignoresDiagnosticOperation(name)).toBe(true);
      expect(diagnosticOperationResult(name, [secret], secret, 2)).toBeUndefined();
    }
    expect(isQuietDiagnosticOperation('snapshot')).toBe(true);
    expect(diagnosticOperationResult('snapshot', [], { providers: [{ apiKey: secret }] }, 2)).toBeUndefined();
  });
  it.each(['trae', 'dsh', 'air', 'webstorm', 'rider'])('omits retired tool %s while retaining supported tools', retired => {
    expect(diagnosticOperationContext('applyConfig', [retired])).toEqual({ operation: 'applyConfig' });
    expect(diagnosticOperationContext('saveBinding', [{ id: retired }])).toEqual({ operation: 'saveBinding' });
    expect(diagnosticOperationContext('applyConfig', ['codex'])).toEqual({ operation: 'applyConfig', toolId: 'codex' });
  });
  it('drops unsupported operation names from old IPC calls', () => {
    for (const retired of ['startGateway', 'beginCopilotLogin', 'connectNetwork', secret]) {
      expect(diagnosticOperationContext(retired as never, [secret])).toEqual({});
      expect(diagnosticOperationResult(retired as never, [secret], { apiKey: secret }, 5)).toBeUndefined();
    }
  });
  it('never incorporates unvalidated object identifiers or upstream configuration', () => {
    expect(diagnosticOperationContext('saveProvider', [{ id: secret, name: secret, baseUrl: `https://${secret}.example.test`, apiKey: secret }])).toEqual({ operation: 'saveProvider', providerId: undefined });
    expect(diagnosticOperationResult('applyConfig', ['opencode'], { filename: secret, content: secret }, 4)).toMatchObject({ event: 'config.apply', context: { toolId: 'opencode', outcome: 'success' } });
    const synced = diagnosticOperationResult('applyConfig', ['vscode'], secret, 4);
    expect(synced).toMatchObject({ event: 'config.apply', context: { operation: 'applyConfig', toolId: 'vscode', outcome: 'success' } });
    expect(JSON.stringify(synced)).not.toContain(secret);
  });
});
