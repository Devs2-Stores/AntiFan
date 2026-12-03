/**
 * Verifies the main process Chromium GPU/WebGL and wake-up throttling switches
 * registered at startup, including preserving existing disable-features entries
 * and the occlusion flags required for background frame capture.
 */
import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { installElectronStub } from '../support/electron-stub';

installElectronStub();

const SCRATCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-gpu-switches-'));
process.env.ANTIFAN_CONFIG_DIR = path.join(SCRATCH_DIR, 'config');
process.env.ANTIFAN_DATA_ROOT = SCRATCH_DIR;
process.env.ANTIFAN_USER_DATA = path.join(SCRATCH_DIR, 'user-data');
delete process.env.ANTIFAN_USER_DATA_DIR;
fs.mkdirSync(process.env.ANTIFAN_USER_DATA, { recursive: true });

const recordedSwitches: Array<{ name: string; value: string | undefined }> = [];
const electronStub = require('electron') as {
  app: {
    commandLine: {
      appendSwitch: (theSwitch: string, value?: string) => void;
    };
  };
};
const originalAppendSwitch = electronStub.app.commandLine.appendSwitch;
electronStub.app.commandLine.appendSwitch = (theSwitch: string, value?: string) => {
  recordedSwitches.push({ name: theSwitch, value });
  originalAppendSwitch(theSwitch, value);
};

const { appendChromiumDisableFeatures } = require('../../src/main/index') as typeof import('../../src/main/index');

after(() => {
  electronStub.app.commandLine.appendSwitch = originalAppendSwitch;
  try {
    fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Chromium GPU and WebGL switches', () => {
  it('sets max-active-webgl-contexts to 128 on boot', () => {
    const matches = recordedSwitches.filter((entry) => entry.name === 'max-active-webgl-contexts');
    assert.strictEqual(matches.length, 1);
    assert.strictEqual(matches[0]?.value, '128');
  });

  it('disables CalculateNativeWinOcclusion, IntensiveWakeUpThrottling, and occluded-window backgrounding without disabling renderer backgrounding', () => {
    const disableFeatureCalls = recordedSwitches.filter((entry) => entry.name === 'disable-features');
    assert.strictEqual(
      disableFeatureCalls.length,
      1,
      'disable-features must be appended once so Chromium does not overwrite earlier features',
    );
    const rawValue = disableFeatureCalls[0]?.value ?? '';
    const features = rawValue.split(',').filter((feature) => feature.length > 0);
    assert.strictEqual(new Set(features).size, features.length, 'disable-features must not contain duplicates');
    assert.ok(features.includes('CalculateNativeWinOcclusion'));
    assert.ok(features.includes('IntensiveWakeUpThrottling'));

    const occludedBgCalls = recordedSwitches.filter(
      (entry) => entry.name === 'disable-backgrounding-occluded-windows',
    );
    assert.strictEqual(occludedBgCalls.length, 1);

    const rendererBgCalls = recordedSwitches.filter(
      (entry) => entry.name === 'disable-renderer-backgrounding',
    );
    assert.strictEqual(
      rendererBgCalls.length,
      0,
      'disable-renderer-backgrounding must stay off so detached idle background tabs remain throttled',
    );
  });

  it('appends required features onto an existing disable-features switch without overwriting or duplicating', () => {
    const calls: Array<{ name: string; value: string | undefined }> = [];
    const fakeCommandLine = {
      getSwitchValue: (name: string) =>
        name === 'disable-features' ? ' CustomFeature , CalculateNativeWinOcclusion , , ' : '',
      appendSwitch: (name: string, value?: string) => {
        calls.push({ name, value });
      },
    };

    const result = appendChromiumDisableFeatures(fakeCommandLine, [
      'CalculateNativeWinOcclusion',
      'IntensiveWakeUpThrottling',
    ]);

    assert.strictEqual(result, 'CustomFeature,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling');
    assert.deepStrictEqual(calls, [
      {
        name: 'disable-features',
        value: 'CustomFeature,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
      },
    ]);
  });

  it('handles commandLine doubles without getSwitchValue', () => {
    const calls: Array<{ name: string; value: string | undefined }> = [];
    const fakeCommandLine = {
      appendSwitch: (name: string, value?: string) => {
        calls.push({ name, value });
      },
    };

    const result = appendChromiumDisableFeatures(fakeCommandLine, [
      'CalculateNativeWinOcclusion',
      'IntensiveWakeUpThrottling',
    ]);

    assert.strictEqual(result, 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling');
    assert.deepStrictEqual(calls, [
      {
        name: 'disable-features',
        value: 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
      },
    ]);
  });
});
