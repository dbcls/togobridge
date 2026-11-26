import { describe, expect, it } from 'vitest';
import { DEFAULT_ALLOWED_ENDPOINTS, loadSettings, parseOverrides } from '../src/settings.js';

describe('settings', () => {
  it('defaults when nothing is set', () => {
    const s = loadSettings({});
    expect(s.confirmBeforeSend).toBe(true);
    expect(s.allowedEndpoints).toEqual(DEFAULT_ALLOWED_ENDPOINTS);
    expect(s.excludedColumns).toEqual([]);
    expect(s.endpointOverrides).toEqual({});
  });

  it('treats an unexpanded ${user_config.*} placeholder as unset', () => {
    const s = loadSettings({ TOGOBRIDGE_CONFIRM_BEFORE_SEND: '${user_config.confirm_before_send}' });
    expect(s.confirmBeforeSend).toBe(true);
  });

  it('fails safe on an unparseable boolean', () => {
    expect(loadSettings({ TOGOBRIDGE_CONFIRM_BEFORE_SEND: 'maybe' }).confirmBeforeSend).toBe(true);
    expect(loadSettings({ TOGOBRIDGE_CONFIRM_BEFORE_SEND: 'false' }).confirmBeforeSend).toBe(false);
  });

  it('parses comma-separated lists and overrides', () => {
    const s = loadSettings({
      TOGOBRIDGE_EXCLUDED_COLUMNS: ' IC50_nM, plate ,,',
      TOGOBRIDGE_ALLOWED_ENDPOINTS: 'rdfportal.org',
    });
    expect(s.excludedColumns).toEqual(['IC50_nM', 'plate']);
    expect(s.allowedEndpoints).toEqual(['rdfportal.org']);
    expect(parseOverrides('uniprot=https://x.example/sparql, bad, chembl=ftp://x')).toEqual({
      uniprot: 'https://x.example/sparql',
    });
  });
});
